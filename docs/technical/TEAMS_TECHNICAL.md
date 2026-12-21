# Teams - Technical Documentation

<!-- This document is optimized for agent consumption using XML tags for structure.
     For human-readable setup guide, see docs/documentation/TEAMS.md -->

<overview>

The Teams integration sends messages and Adaptive Cards to Microsoft Teams channels via the Microsoft Graph API. Authentication is handled by MSAL (Microsoft Authentication Library) in two modes: device-code (interactive, delegated permissions) and client-credentials (automated, application permissions).

**Package:** `@mcp-consultant-tools/teams`
**Binaries:** `mcp-teams` (MCP server), `mcp-teams-cli` (CLI)
**Tools:** 16 total (3 auth + 2 discovery + 2 channel sends + 3 channel reads/reply + 4 chats + 2 reactions)

</overview>

<architecture>

## Package Structure

```
packages/teams/src/
  index.ts                    # MCP server entry point
  context-factory.ts          # Shared createServiceContext() for CLI
  types.ts                    # TypeScript interfaces (TeamsConfig, AdaptiveCard, etc.)
  tool-examples.ts            # descWithExamples() + domain-specific example arrays
  cli.ts                      # CLI entry point (Commander.js)
  message-content.ts          # markdownToHtml / sanitizeHtml / htmlToText / truncateText
  auth/
    token-cache.ts            # MSAL ICachePlugin, AES-256-GCM encrypted at rest
  services/
    index.ts                  # Barrel export
    teams-service.ts          # TeamsService class (auth + discovery + channel sends)
    message-service.ts        # MessageService class (message reads, replies, chats)
    attachment-service.ts     # AttachmentService class (save a message's images and files)
    group-chat-service.ts     # GroupChatService class (group messages, adding chat members)
    __tests__/
      message-service.test.ts # Stubbed-Graph tests: endpoint paths + response mapping
      teams-service.test.ts   # Discovery queries, incl. what must NOT be sent
  tools/
    index.ts                  # registerAllTools() aggregator
    authenticate.ts           # authenticate, auth-status, logout tools
    send-message.ts           # send-channel-message tool
    send-card.ts              # send-adaptive-card tool
    list-channels.ts          # list-teams, list-channels tools
    read-channel.ts           # get-channel-messages, get-message-replies, reply-to-message
    chats.ts                  # list-chats, get-chat-messages, send-chat-message, mark-chat-read,
                              # update-chat-message, delete-chat-message, undo-delete-chat-message
    read-channel.ts           # get-channel-messages, get-message-replies, reply-to-message,
                              # update/delete/undo-delete-channel-message
    reactions.ts              # react-to-channel-message, react-to-chat-message
    attachments.ts            # download-message-attachments
    group-chats.ts            # send-group-message, add-chat-member
    format-messages.ts        # Shared reader-facing rendering for messages and chats
    __tests__/
      format-messages.test.ts # Flag rendering, incl. suppressed enum placeholders
  cards/
    templates.ts              # Adaptive Card template builders
  cli/
    output.ts                 # Cache dir: .mcp-teams-cache
    commands/
      index.ts                # registerAllCommands() aggregator
      auth-commands.ts        # auth login/status/logout
      message-commands.ts     # list-teams, list-channels, send-message, send-card
      read-commands.ts        # the 9 read/reply/chat/reaction commands (CLI parity)
      attachment-commands.ts  # download-message-attachments
      group-chat-commands.ts  # send-group-message, add-chat-member
```

**Service split.** `MessageService` takes `TeamsService` in its constructor and calls `teams.getGraphClient()`, so auth, the token cache and the sign-in are owned in exactly one place. `TeamsService` exposes `getGraphClient()`, `getTeamId()`, `getChannelId()`, `getMe()` and `getTenantId()` for that purpose. The split exists to keep each service near the repo's <500-line target rather than pushing `teams-service.ts` toward the 1,000-line hard limit.

## ServiceContext

`types.ts` defines a single-service context:

```typescript
export interface ServiceContext {
  readonly teams: TeamsService;
}
```

Both `index.ts` and `context-factory.ts` create this with a lazy getter - `TeamsService` is instantiated on the first tool call, at which point environment variables are validated.

## Environment Variable Validation

Validation occurs in `createServiceContext()` when the service is first accessed:

- `TEAMS_CLIENT_ID` - always required; throws with Azure portal instructions if missing
- `TEAMS_TENANT_ID` - always required; throws with Azure portal instructions if missing
- `TEAMS_CLIENT_SECRET` - required only when `TEAMS_AUTH_MODE=client-credentials`

</architecture>

<authentication>

## Authentication Modes

| Mode | `TEAMS_AUTH_MODE` value | User interaction | MSAL client type |
|------|------------------------|------------------|------------------|
| Device Code (default) | `device-code` (or omit) | Yes - browser sign-in | `PublicClientApplication` |
| Client Credentials | `client-credentials` | None | `ConfidentialClientApplication` |

<auth-mode name="device-code">

### Device Code Flow

**Scopes requested** (`DEVICE_CODE_SCOPES` in `services/teams-service.ts`):
- `User.Read`
- `User.ReadBasic.All`
- `Team.ReadBasic.All`
- `Channel.ReadBasic.All`
- `ChannelMessage.Read.All`
- `ChannelMessage.Send`
- `Chat.ReadWrite`
- `Chat.Create`
- `Group.Read.All`
- `offline_access`

> **Do not add an unconsented scope to this array.** In a tenant where only `User.Read`, `email`, `openid` and `profile` are classified low impact, an unconsented scope cannot be self-consented - it fails at *sign-in*, taking the whole server down rather than degrading the one tool that needed it. A capability requiring an eleventh scope should be raised, not implemented.

> **`ChannelMessage.Edit` is deliberately absent even where it is consented.** No published Graph method accepts it. Editing a channel message's content is `PATCH /teams/{teamId}/channels/{channelId}/messages/{messageId}`, whose delegated permission is `ChannelMessage.ReadWrite` or `Group.ReadWrite.All`. Requesting `ChannelMessage.Edit` widens the token without enabling a single call, so there is no `edit-channel-message` tool.

`offline_access` is what enables silent renewal. Listing it explicitly is safe for cache matching: `OIDC_DEFAULT_SCOPES` in `@azure/msal-common` includes it, and `ScopeSet.createSearchScopes()` strips OIDC scopes before cache lookups, so it cannot cause an `acquireTokenSilent` miss.

**Required Azure AD App Registration settings:**
1. Go to https://entra.microsoft.com → App registrations → New registration
2. Supported account types: Single tenant (or multi-tenant if needed)
3. In Authentication → enable **"Allow public client flows"**
4. In API permissions → Microsoft Graph → **Delegated** permissions: add all 8 scopes above
5. Grant admin consent
6. Add **no** client secret and no certificate - device-code mode holds no standing credential

**Flow mechanics:**

`startAuthentication()` calls `msalPublicClient.acquireTokenByDeviceCode()` with a `deviceCodeCallback`. The callback fires immediately with the user code and URL, at which point the method resolves the outer Promise and returns to the caller - it does NOT block. MSAL continues polling Azure AD in the background via the inner `authPromise`.

The pending auth state is stored in `this.pendingAuth`:

```typescript
interface PendingAuth {
  userCode: string;
  verificationUri: string;
  expiresAt: number;           // Unix ms timestamp
  promise: Promise<AuthResult>; // Resolves when user completes sign-in
}
```

When any other tool (e.g., `get-channel-messages`) calls `getAccessToken()`, it checks:
1. In-memory token - use if valid
2. **Silent refresh** - `getAllAccounts()`, then `acquireTokenSilent({ account, scopes })`. This is the path that normally succeeds after the access token expires
3. `pendingAuth` - race against a 2-second timeout; if still pending, throw a helpful error with the URL/code
4. No token and no pending auth - throw "Not authenticated" error directing user to call `authenticate`

`InteractionRequiredAuthError` from step 2 means the refresh token itself has expired or been revoked, so the method returns null and falls through to step 3. Any other error propagates rather than being swallowed into a misleading "not authenticated".

**Token persistence:**

```
~/.mcp-consultant-tools/teams-token-cache-{clientId}.enc
```

`auth/token-cache.ts` registers an MSAL `ICachePlugin` on the `PublicClientApplication`, so MSAL persists the whole serialized token cache - access token *and* refresh token - automatically:

- `beforeCacheAccess` → decrypt file → `context.tokenCache.deserialize()`
- `afterCacheAccess` → if `context.cacheHasChanged` → `serialize()` → encrypt → write

Encryption is AES-256-GCM (`IV[16] + authTag[16] + ciphertext`) under `scryptSync(hostname + username, 'mcp-teams-auth', 32)`, written at mode 0600 in a 0700 directory. The machine-derived key protects a copied cache file only from someone who does not know the host name and user name (the salt is public; see `docs/KNOWN_ISSUES.md`, "The teams server still keeps its sign-in in a file with a machine-derived key"); a decrypt failure is logged and treated as an empty cache so MSAL falls back to device code.

A 5-minute expiry buffer is applied via `applyToken()`: `tokenExpirationTime = expiresOn - 5 * 60 * 1000`. Per-clientId filenames replace the old in-file `clientId` check.

**Legacy token migration (v35).**

The pre-v35 format was a plaintext `~/.mcp-consultant-tools/teams-auth.json` holding a bare access token with five scopes and no refresh token. `discardLegacyToken()` deletes it on construction rather than migrating it - a narrower token reused silently 403s on every read tool with no visible cause. `logout()` also removes the MSAL account from the in-memory cache, so a logout followed by an `auth-status` in the same process reports `not_authenticated` instead of resurrecting the cached account.

**403 diagnosis.** `MessageService` wraps 403 responses with a note that this is a permissions failure and that logging out will not fix it: a silent refresh already picks up any newly consented permission, and logging out only deletes the refresh token.

**How long a sign-in lasts.** As long as the refresh token: Entra keeps it valid on a rolling basis while it is used, unless it is revoked or a Conditional Access sign-in frequency applies. The hourly access token renews silently. In practice, one device-code sign-in lasts weeks, and only `logout` (or a revocation) ends it early.

</auth-mode>

<auth-mode name="client-credentials">

### Client Credentials Flow

**Required Azure AD App Registration settings:**

| Permission | Type | Purpose |
|------------|------|---------|
| `ChannelMessage.Send` | Application | Send messages to channels |
| `Group.Read.All` | Application | List teams (via group filter) |
| `Team.ReadBasic.All` | Application | Read team information |

Admin consent is required for all application permissions.

**Flow mechanics:**

`getTokenClientCredentials()` calls `msalConfidentialClient.acquireTokenByClientCredential()` with scope `https://graph.microsoft.com/.default`. This is synchronous from the caller's perspective - the token is returned immediately and cached with a 5-minute buffer.

The `authenticate` tool in client-credentials mode validates credentials by attempting token acquisition and returns `status: "authenticated"` or `status: "failed"` with an error message.

</auth-mode>

<auth-status-states>

### Auth Status States

```typescript
type AuthStatus =
  | "authenticated"      // Valid token exists (in-memory or disk cache)
  | "not_authenticated"  // No token, no pending flow
  | "pending"            // Device code flow started, user not yet signed in
  | "expired";           // Token file exists but has expired
```

`getAuthStatus()` in client-credentials mode always returns `"authenticated"` - the actual token is acquired lazily on the first Graph API call.

</auth-status-states>

</authentication>

<tool-reference>

## Tool Reference

<tool-group name="authentication">

### Authentication Tools

**File:** `packages/teams/src/tools/authenticate.ts`

<tool name="authenticate">

#### authenticate

Starts the authentication flow.

- **Device-code mode:** Returns `status: "pending"` with `userCode` and `verificationUri`. Token acquisition completes in the background when the user signs in.
- **Client-credentials mode:** Attempts token acquisition immediately. Returns `status: "authenticated"` on success or `status: "failed"` with error details.
- If already authenticated, returns `status: "authenticated"` without re-initiating the flow.
- If a device-code flow is already pending (not expired), returns the existing `userCode` and remaining time instead of starting a new flow.

**Parameters:** None

**Response (device-code pending):**
```
Please authenticate:

1. Open this URL: https://microsoft.com/devicelogin
2. Enter this code: ABC123XYZ
3. Sign in with your Microsoft account

The authentication will complete automatically once you sign in.
```

</tool>

<tool name="auth-status">

#### auth-status

Returns the current authentication state. Reads the in-memory token, then `pendingAuth`, then **attempts a silent refresh** from the cached refresh token - so an expired access token backed by a live refresh token reports `authenticated` rather than sending the user back to the device-code flow. Reports `expired` only when a cache file exists but the refresh token is no longer usable. Not strictly side-effect-free: a successful silent refresh updates the in-memory token and the cache file.

**Parameters:** None

**Response fields:** `status`, `authMode`, `accessTokenExpiresAt` and `renewsAutomatically: true` (when authenticated), `message`. The access-token time is when the current hourly token lapses and is replaced silently, not when the sign-in ends; the field is deliberately not called `expiresAt`, because an agent read that as a deadline and logged out to renew.

</tool>

<tool name="logout">

#### logout

Clears all authentication state. **Refuses unless `confirm: true`**, and the CLI's `auth logout` needs `--confirm`. Never call it to renew or extend a sign-in: it deletes the refresh token, so the next use needs a new device code. Async as of v35, because removing the MSAL account is an async cache operation:
- Sets `accessToken = null`, `tokenExpirationTime = 0`, `pendingAuth = null`, `me = null`
- Calls `removeAccount()` for every account in the MSAL token cache - without this, a logout followed by an `auth-status` in the same process would silently resurrect the cached account via silent refresh
- Deletes the encrypted cache file `~/.mcp-consultant-tools/teams-token-cache-{clientId}.enc`
- Deletes the pre-v35 plaintext `~/.mcp-consultant-tools/teams-auth.json` if it exists

Note: Clearing `pendingAuth` does not cancel the background MSAL polling - if the user completes sign-in after logout, the polling promise resolves but the token is no longer stored (since `pendingAuth` is null when the callback fires).

**Parameters:** None

</tool>

</tool-group>

<tool-group name="messaging">

### Messaging Tools

<tool name="send-channel-message">

#### send-channel-message

**File:** `packages/teams/src/tools/send-message.ts`

Sends a text or markdown message to a Teams channel.

**Parameters:**

| Parameter | Type | Required | Default | Description |
|-----------|------|----------|---------|-------------|
| `teamId` | string | No* | - | Team GUID (*required if `TEAMS_DEFAULT_TEAM_ID` not set) |
| `channelId` | string | No* | - | Channel ID (*required if `TEAMS_DEFAULT_CHANNEL_ID` not set) |
| `message` | string | Yes | - | Message content |
| `format` | `"text"` \| `"markdown"` | No | `"markdown"` | Message format |
| `importance` | `"normal"` \| `"high"` \| `"urgent"` | No | `"normal"` | Message importance |

**Markdown processing pipeline:**

When `format = "markdown"`, the message is converted before sending:

```
Markdown Input
    ↓
marked.parse()        (markdown → HTML, synchronous)
    ↓
DOMPurify.sanitize()  (XSS protection via jsdom window)
    ↓
Sanitized HTML → sent with contentType: "html"
```

Allowed HTML tags after sanitization:
```
p, br, strong, b, em, i, u, s, strike,
code, pre, blockquote, ul, ol, li, a,
h1, h2, h3, h4, h5, h6,
table, thead, tbody, tr, th, td
```

Allowed attributes: `href`, `target`

When `format = "text"`, content is sent as-is with `contentType: "text"`.

**Graph API call:**
```
POST /teams/{teamId}/channels/{channelId}/messages
{
  body: { content: "<p>...</p>", contentType: "html" },
  importance: "high"  // omitted when "normal"
}
```

The `importance` field is only included in the payload when it is `"high"` or `"urgent"`.

</tool>

<tool name="send-adaptive-card">

#### send-adaptive-card

**File:** `packages/teams/src/tools/send-card.ts`

Sends an Adaptive Card to a Teams channel. Accepts either a pre-built template or raw card JSON.

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `teamId` | string | No* | Team GUID |
| `channelId` | string | No* | Channel ID |
| `template` | `"release-announcement"` \| `"beta-release"` \| `"hotfix"` | Conditional | Template name (required unless `card` provided) |
| `templateData` | object | Conditional | Data for template (required when `template` is set) |
| `card` | object | Conditional | Raw Adaptive Card JSON (required when `template` not set) |
| `importance` | `"normal"` \| `"high"` \| `"urgent"` | No | Message importance |

**templateData fields:**

| Field | Required | Description |
|-------|----------|-------------|
| `packageName` | Yes | e.g., `"@mcp-consultant-tools/azure-devops"` |
| `version` | Yes | e.g., `"27.0.0"` |
| `summary` | Yes | One-sentence release summary |
| `date` | Yes | Release date string, e.g., `"2025-01-16"` |
| `releaseType` | Yes | e.g., `"Minor Release"`, `"Patch"`, `"Major"` |
| `changes` | Yes | Markdown-formatted changelog |
| `releaseNotesUrl` | No | URL → renders "View Release Notes" action button |
| `npmUrl` | No | URL to npm package; auto-generated as `https://www.npmjs.com/package/{packageName}` if omitted |

**Graph API call:**
```
POST /teams/{teamId}/channels/{channelId}/messages
{
  body: { contentType: "html", content: "" },
  attachments: [{
    id: "adaptive-card-1",
    contentType: "application/vnd.microsoft.card.adaptive",
    content: "{...card JSON as string...}"
  }],
  importance: "urgent"  // omitted when "normal"
}
```

</tool>

<tool name="list-teams">

#### list-teams

**File:** `packages/teams/src/tools/list-channels.ts`

Lists Teams the authenticated user/app has access to.

**Parameters:** None

**Graph API endpoint (mode-dependent):**

| Auth Mode | Endpoint |
|-----------|----------|
| `device-code` | `GET /me/joinedTeams?$select=id,displayName,description&$top=100` |
| `client-credentials` | `GET /groups?$filter=resourceProvisioningOptions/Any(x:x eq 'Team')&$select=id,displayName,description&$top=100` |

**Response shape:**
```typescript
TeamInfo[] = Array<{ id: string; displayName: string; description?: string }>
```

</tool>

<tool name="list-channels">

#### list-channels

**File:** `packages/teams/src/tools/list-channels.ts`

Lists channels in a specific Team.

**Parameters:**

| Parameter | Type | Required | Description |
|-----------|------|----------|-------------|
| `teamId` | string | No* | Team GUID (*required if `TEAMS_DEFAULT_TEAM_ID` not set) |

**Graph API call:**
```
GET /teams/{teamId}/channels?$select=id,displayName,description,membershipType
```

**Response shape:**
```typescript
ChannelInfo[] = Array<{
  id: string;
  displayName: string;
  description?: string;
  membershipType?: "standard" | "private" | "shared";
}>
```

</tool>

</tool-group>

<tool-group name="message-read">

### Message Read Tools

Output volume is the primary design constraint: a busy channel will exhaust a context window. All reads default to 20 messages and clamp to Graph's maximum of 50 (`clampTop()`). Bodies are flattened to plain text by `htmlToText()` and share a single 30,000-character budget per read, allocated by `allocateBodyBudgets()` in `tools/format-messages.ts` and applied by `truncateText()`. The budget is shared rather than per-message, so a one-message read can spend all of it on that message while a 50-message read still cannot exceed the total. Shorter messages are served first and release what they do not use, so one long message in an otherwise ordinary read comes back whole. A body that still does not fit says how to get the rest.

**Mentions arrive one `<at>` element per word.** Graph splits a multi-word mention across several `<at>` elements, each with its own `mentions[]` entry, all resolving to the same entity - so `Jane Doe` is emitted as `<at id="0">Jane</at>&nbsp;<at id="1">Doe</at>` and renders as `@Jane @Doe` if taken at face value. `htmlToText(html, contentType, mentions)` coalesces runs of `<at>` elements **keyed on the resolved entity id** - `mentioned.user.id`, falling back to `conversation`/`application`/`tag`. Keying on adjacency instead would fuse two different people mentioned back to back into one fabricated name. Without a `mentions[]` array there is nothing to key on, so elements render separately rather than being guessed at; `toMessageInfo()` therefore has to pass `message.mentions` through, and a service-level test asserts that plumbing rather than only testing the renderer.

**`<emoji>` elements carry the character in `alt`** and have no text content, so without an explicit branch every emoji in every message body silently disappears on read. `htmlToText` substitutes `alt`, falling back to `title`.

**`textContent` discards an anchor's `href`.** Only the label survives, and it reads as ordinary prose, so a message that lost a URL looks intact and nothing signals the loss - the reader has to open Teams to recover it. `htmlToText` renders anchors as `[label](href)`. Where the label is already the URL, which is what Teams emits for a pasted link, it renders as the bare URL rather than `[https://x](https://x)`; the comparison sets aside a `mailto:`/`tel:` scheme and a trailing slash. An anchor with no `href` renders as its label, one with no label as its URL, and one whose label merely resembles a different URL still renders as a markdown link, so the real target is never hidden behind a plausible label.

**An attachment's identity lives outside the body.** The body carries only `<attachment id="...">`; the file name, the `contentUrl` a preview card points at, and the message a reply is quoting are all in the sibling `attachments[]` array. `htmlToText(html, contentType, mentions, attachments)` joins them by `id`, so a file or unfurled link renders as `[attachment: Report.docx - https://…]` and a `messageReference` as `[quoted reply from Jane Doe: the quoted text]`, clipped at 200 characters. Without the array every attachment of every kind renders as an identical `[attachment]`, which makes a link-preview card indistinguishable from a quoted reply. **A quoted reply's text exists nowhere else in the response** - it is carried in the attachment's `content` as a JSON string (`messagePreview`, `messageSender.user.displayName`), so not reading it leaves the reader inferring from chronology which message a reply answered. Same plumbing requirement as `mentions[]`: `toMessageInfo()` and `toSearchHit()` both pass their attachments through. An attachment Graph sends with no matching placeholder is appended on its own line rather than dropped.

Every rendered message carries its ID, because that ID is the required input to `reply-to-message` and `get-message-replies`.

**Shared response shape** (`MessageInfo`):

```typescript
{
  id: string;                     // Required by reply/reaction calls
  createdDateTime: string;
  lastModifiedDateTime?: string;
  authorName: string;             // Falls back to bot name, then "System"
  authorId?: string;              // AAD user id - the only usable @-mention source
  text: string;                   // HTML stripped, <at> rendered as @Name
  replyCount?: number;
  importance?: string;
  messageType?: string;           // "message", "systemEventMessage", ...
  webUrl?: string;
  isDeleted?: boolean;
  reactions?: {                   // Absent when the message has none
    emoji: string;                // Graph's reactionType: the emoji itself, e.g. "👍"
    name?: string;                // Graph's displayName, e.g. "Like"
    userId?: string;
    userName?: string;            // Resolved - Graph sends displayName: null
    createdDateTime?: string;
  }[];
}
```

**Reactions on reads.** `chatMessage.reactions` comes back on the ordinary v1.0 list and get calls for chats, channel messages, replies and channel delta, so no extra permission or `$expand` is needed. Confirmed live 2026-10-08 on a chat message: `reactionType` is the emoji character (`"👍"`), not the friendly name the setReaction docs suggest, `displayName` carries the name (`"Like"`), and the reacting user arrives as `user.user.id` with `displayName: null`. Names are therefore resolved after mapping: first from the authors already in the same read, then by `GET /users/{id}?$select=displayName` (`User.ReadBasic.All`), once per unknown id per read. A failed lookup leaves the name unset and the reaction still renders as `by unknown user`. The rendered line is `Reactions: 👍 Like by Jane Doe 13:17`, with the date added when the reaction came on a later day than the message. Channel reads and custom (non-standard) emoji are covered by unit tests only; a custom emoji is expected to carry `reactionContentUrl` and is rendered with whatever `reactionType` and `displayName` Graph sends.

<tool name="get-channel-messages">

#### get-channel-messages

`GET /teams/{teamId}/channels/{channelId}/messages` - delegated `ChannelMessage.Read.All`.

**Parameters:** `teamId?`, `channelId?`, `top?` (1-50, default 20), `since?`, `until?` (ISO-8601)

Returns root messages only. Replies are deliberately **not** expanded (`$expand=replies` would pull up to 200 replies per message), keeping a wide skim cheap; use `get-message-replies` on a returned ID instead.

**Date filtering is client-side here.** The Graph channel-messages endpoint supports only `$top` and `$expand` - not `$filter` or `$orderby` - so `since`/`until` are applied over the fetched page by `applyDateRange()`. A range narrower than expected usually means `top` needs widening. Graph also sorts channel messages by last-modified date of the whole reply chain, not of the root message.

</tool>

<tool name="get-message-replies">

#### get-message-replies

`GET /teams/{teamId}/channels/{channelId}/messages/{messageId}/replies` - delegated `ChannelMessage.Read.All`.

**Parameters:** `messageId` (required), `teamId?`, `channelId?`, `top?` (1-50, default 20)

</tool>

<tool name="reply-to-message">

#### reply-to-message

`POST /teams/{teamId}/channels/{channelId}/messages/{messageId}/replies` - delegated `ChannelMessage.Send`.

**Parameters:** `messageId` (required), `message` (required), `teamId?`, `channelId?`, `format?` (`"text"` | `"markdown"`, default `"markdown"`)

Markdown is converted and sanitized by `markdownToHtml()` before it reaches Graph. Returns the new reply's ID and `webUrl`.

</tool>

</tool-group>

<tool-group name="chats">

### Chat Tools

All four operate on the delegated `Chat.ReadWrite` scope.

<tool name="list-chats">

#### list-chats

`GET /me/chats` - least privilege `Chat.ReadBasic`; `Chat.ReadWrite` is higher and sufficient.

**Parameters:** `top?` (1-50, default 20), `includeMembers?` (boolean)

Ordered by `lastMessagePreview/createdDateTime desc` (descending only - Graph does not support ascending here). `includeMembers` adds `members` to the expand; Graph caps expanded members at **25 per chat regardless of `$top`**, so member lists on large group chats may be partial. Each member also carries `email`, `tenantId` and `roles` from the same expansion (Graph's `aadUserConversationMember`), returned as `members[]` in `--json` with no extra call or scope. The table shows `Name <email>`, plus `(external, tenant:<id>)` for a home tenant other than the configured `TEAMS_TENANT_ID` or `(external, guest)` for the guest role (a B2B guest can carry the host tenant's id, so the role is the sign there); `external` is left unset when the configured tenant is not a tenant id and the member is no guest, and the table then shows that member's `(tenant:<id>)`, or `(external: tenant unknown)` when Graph sent no tenant, so an outsider never reads as a colleague. A member that is not an Entra user (Graph's `@odata.type` is not `aadUserConversationMember`: a personal Microsoft account, an anonymous meeting guest) is always external, shown as `(external, personal account)` or `(external, anonymous guest)`. The table is the MCP tool's output; the CLI's plain summary lists names only, and `--json` carries every field (and is written to the `.context/` read cache, so that file now holds member emails). Verified 2026-12-21 against a live tenant (read-only: every member returned an email and a tenant id); no member from another organisation was in that sample, so a guest's shape (Graph documents `email` as nullable) is mapped from the reference, and a null email is left out rather than rendered.

**`lastMessagePreview` is always expanded** (`$expand=lastMessagePreview`, or `members,lastMessagePreview` with `includeMembers`). Graph will order by this property without it being expanded, but **does not return it** - so the list sorted correctly while the timestamp behind the sort was absent from every response. The rendered "Last activity" column then fell back to `lastUpdatedDateTime`, which tracks changes to the chat itself (topic, membership) rather than messages in it and can sit weeks behind: a chat whose last message arrived that morning displayed a six-week-old date.

**Response shape** (`ChatInfo`): `id`, `topic?`, `chatType`, `memberNames?`, `lastMessageDateTime?`, `lastUpdatedDateTime?`, `webUrl?`. Present `lastMessageDateTime` as activity - it is the property the list is ordered by. `lastUpdatedDateTime` is retained because it is real data, but it is not activity. One-on-one chats have no topic - the renderer substitutes member names when available.

</tool>

<tool name="get-chat-messages">

#### get-chat-messages

`GET /chats/{chatId}/messages` - least privilege `Chat.Read`; `Chat.ReadWrite` is higher and sufficient.

**Parameters:** `chatId` (required), `top?` (1-50, default 20), `since?`, `until?` (ISO-8601)

**Date filtering is server-side here**, unlike channel reads. Graph only honours `$filter` when `$orderby` names the same property, so both are set to `lastModifiedDateTime` - the one property accepting both `gt` and `lt` (`createdDateTime` supports `lt` only). Requests without a range send neither parameter.

</tool>

<tool name="send-chat-message">

#### send-chat-message

`POST /chats/{chatId}/messages` - least privilege `ChatMessage.Send`; `Chat.ReadWrite` is higher and sufficient.

**Parameters:** `chatId` (required), `message` (required), `format?` (`"text"` | `"markdown"`, default `"markdown"`)

Cannot create a chat - Graph requires an existing chat ID, and this registration cannot search the directory to assemble participants. Use `list-chats` first.

</tool>

<tool name="mark-chat-read">

#### mark-chat-read

`POST /chats/{chatId}/markChatReadForUser` - delegated `Chat.ReadWrite` (the only permission Graph lists for this action).

**Parameters:** `chatId` (required)

Graph requires a `teamworkUserIdentity` body identifying the user to mark read:

```json
{ "user": { "id": "<signed-in user AAD id>", "tenantId": "<tenant id>" } }
```

The ID comes from `TeamsService.getMe()` (`GET /me`, `User.Read`, cached for the process lifetime) and the tenant from config - which is why `User.Read` is a required scope rather than incidental. Returns `204 No Content`.

</tool>

<tool name="update-chat-message">

#### update-chat-message

`PATCH /chats/{chatId}/messages/{messageId}` - delegated `Chat.ReadWrite`. Returns `204 No Content`.

**Parameters:** `chatId` (required), `messageId` (required), `message` (required), `format?` (`"text"` | `"markdown"`, default `"markdown"`)

Replaces the whole body; Graph offers no partial update, so an @-mention present in the original and absent from the replacement is dropped. Content goes through the same `buildOutboundMessage` helper as `send-chat-message`, so markdown conversion, HTML sanitisation and `@[Name]` resolution behave identically on an edit and on a send. Only the sender can edit their own message, which is enforced by Graph rather than pre-checked.

The channel equivalent is `update-channel-message`, which needs a different scope - see below.

</tool>

<tool name="delete-chat-message">

#### delete-chat-message

`POST /users/{signed-in user id}/chats/{chatId}/messages/{messageId}/softDelete` - delegated `Chat.ReadWrite`. Returns `204 No Content`.

**Parameters:** `chatId` (required), `messageId` (required)

**The `/users/{id}` segment is mandatory.** `POST /chats/{chatId}/messages/{messageId}/softDelete` answers `405 Method Not Allowed`; the users-scoped form is the only one Graph exposes, which is why this path calls `TeamsService.getMe()` where the edit path does not. The id in the segment is the signed-in user, not the chat.

Soft delete, so `undo-delete-chat-message` restores the message under the same IDs. Carries `destructiveHint: true`.

</tool>

<tool name="undo-delete-chat-message">

#### undo-delete-chat-message

`POST /users/{signed-in user id}/chats/{chatId}/messages/{messageId}/undoSoftDelete` - delegated `Chat.ReadWrite`. Returns `204 No Content`.

**Parameters:** `chatId` (required), `messageId` (required)

Same path shape and the same `/users/{id}` requirement as the delete. Shipped alongside the delete rather than later, because an agent-driven delete that cannot be reversed is a sharper edge than the problem being solved.

</tool>

<tool name="update-channel-message">

#### update-channel-message

`PATCH /teams/{teamId}/channels/{channelId}/messages/{messageId}` - delegated `ChannelMessage.ReadWrite` (or `Group.ReadWrite.All`, which is far broader and not worth taking). With `replyId`, `…/messages/{messageId}/replies/{replyId}`. Returns `204 No Content`.

**Parameters:** `messageId` (required), `message` (required), `replyId?`, `teamId?`, `channelId?`, `format?`

Same whole-body replacement semantics as `update-chat-message`, and the same `buildOutboundMessage` path for markdown, sanitisation and `@[Name]` resolution.

**`ChannelMessage.ReadWrite` is deliberately absent from `DEVICE_CODE_SCOPES`.** Entra returns every admin-consented scope in the `scp` claim regardless of what MSAL requests, so a registration that has it works with no code change and no fresh sign-in - the cached refresh token picks it up on its next silent renewal. Requesting it explicitly would gain nothing and would break registrations that lack it at **sign-in**, killing all 29 tools instead of these 3.

`ChannelMessage.Edit` does **not** substitute for it, despite the name and despite being consentable without an administrator. Graph rejects it on every published method.

</tool>

<tool name="delete-channel-message">

#### delete-channel-message

`POST /teams/{teamId}/channels/{channelId}/messages/{messageId}/softDelete` - delegated `ChannelMessage.ReadWrite`. With `replyId`, the `…/replies/{replyId}/softDelete` form. Returns `204 No Content`.

**Parameters:** `messageId` (required), `replyId?`, `teamId?`, `channelId?`

**Unlike the chat delete, this takes no `/users/{id}` segment** - the team and channel already scope the message. Edit, delete and restore share one path builder so a reply cannot be addressed correctly by one and wrongly by another. Carries `destructiveHint: true`.

</tool>

<tool name="undo-delete-channel-message">

#### undo-delete-channel-message

`POST /teams/{teamId}/channels/{channelId}/messages/{messageId}/undoSoftDelete` - delegated `ChannelMessage.ReadWrite`. Returns `204 No Content`.

**Parameters:** `messageId` (required), `replyId?`, `teamId?`, `channelId?`

</tool>

<error-handling name="chat-edit-delete-403s">

#### Three 403s that do not mean what they say

`wrapGraphError` in `services/message-service.ts` checks these ahead of the generic "your token predates a scope change" advice, because that advice actively misleads on all three.

| Inner error | Actual cause | Remedy |
|---|---|---|
| `MessageIdNotInAllowedRange` | The message is older than the window Graph will act on. Nothing to do with permissions, despite the outer code reading `InsufficientPrivileges`. | Use an id from a recent read. An older message cannot be changed through the API at all. |
| `AclCheckFailed` | Graph accepted the scope and the request; **Teams** refused the action. A tenant messaging policy forbidding users to delete their own sent messages, which applies to chats and channels alike. Edit and delete are separate policy switches, so edit often works where delete does not. | Check whether the Teams client offers the same action on the same message. If not, a Teams administrator has to change the messaging policy - no scope change helps. |
| `Missing scope permissions … ChannelMessage.ReadWrite` | The channel edit/delete path on a registration without that admin-consented scope. | An administrator grants it on the registration. No code change and no fresh sign-in needed afterwards - the cached refresh token picks the scope up on its next silent renewal. |

The inner error lives in the Graph client's `body` property, not in `message`, so all three are matched against both.

</error-handling>

<tool name="react-to-channel-message">

#### react-to-channel-message

`POST /teams/{teamId}/channels/{channelId}/messages/{messageId}/setReaction` (or `/unsetReaction`) - delegated `ChannelMessage.Send`. With `replyId`, the path becomes `.../messages/{messageId}/replies/{replyId}/setReaction`; same permission.

**Parameters:** `messageId` (required), `replyId?`, `teamId?`, `channelId?`, `reactionType?` (`like` | `angry` | `sad` | `laugh` | `heart` | `surprised`, default `like`), `action?` (`add` | `remove`, default `add`)

Body is `{ "reactionType": "<emoji>" }` for both actions - `unsetReaction` also requires the type, since a user may hold only one reaction of each type on a message. The reaction is attributed to the signed-in user; in client-credentials mode there is no user identity to attribute it to. Returns `204 No Content`.

**The wire value is the Unicode emoji character, not the friendly name.** Graph rejects the name with HTTP 400 `BadRequest` - *"Unicode 'like' in the payload is not supported"* - on both `v1.0` and `beta`, and on both `setReaction` and `unsetReaction`. Callers always use the friendly names; `REACTION_EMOJI` in `services/message-service.ts` maps name → emoji immediately before the `.post()`. The mapping below is confirmed against a live tenant, not inferred from the Graph reference (which documents the names):

| Friendly name | Wire value | `displayName` Graph stores |
|---------------|-----------|----------------------------|
| `like` | 👍 | Like |
| `angry` | 😠 | Angry |
| `sad` | 😢 | Crying |
| `laugh` | 😆 | Laugh |
| `heart` | ❤️ (U+2764 U+FE0F) | Heart |
| `surprised` | 😮 | Surprised |

`❤️` is two code points; the variation selector is part of the confirmed value. Graph also accepts 😡, 😂 and 😲 as *distinct* reactions, so the enum could widen later.

</tool>

<tool name="react-to-chat-message">

#### react-to-chat-message

`POST /chats/{chatId}/messages/{messageId}/setReaction` (or `/unsetReaction`) - delegated `Chat.ReadWrite`.

**Parameters:** `chatId` (required), `messageId` (required), `reactionType?` (default `like`), `action?` (default `add`)

Same body and semantics as the channel variant, including the name → emoji mapping. Returns `204 No Content`.

</tool>

</tool-group>

<tool-group name="people">

### People Tools

`PeopleService` (`src/services/people-service.ts`) shares `TeamsService`'s authenticated Graph client. The resolver is module-level rather than a method, because `src/mentions.ts` needs the same lookup and cannot reach the class: `PeopleService` depends on `TeamsService`, which owns one of the five outbound paths that can carry a mention.

**A tenant directory is not a staff list.** `$search` on `/users` returns guests - suppliers, client contacts, personal addresses invited to a channel - beside colleagues, and an email domain is easy to skim past. Both tools distinguish them; `resolveDirectoryUser()` refuses to act on one named by anything other than their exact address. See the resolution contract below.

<tool name="find-user">

#### find-user

`GET /users?$search=...` - delegated `User.ReadBasic.All`.

**Parameters:** `query` (required), `top?` (1-25, default 10)

Searches `displayName`, `mail` and `userPrincipalName` in one call, and returns each match's name, email, job title, guest status and **AAD user id** - the id an @-mention payload needs.

**`$search` on `/users` is an advanced query.** Graph rejects it without **both** the `ConsistencyLevel: eventual` header and `$count=true`, and the resulting error names neither. Both are sent unconditionally.

**The term is interpolated into quoted `"field:term"` clauses**, so `"` and `\` are stripped before it goes on the wire. A stray quote splits one clause into several and Graph answers with a parse error rather than a result.

**Guest detection reads the UPN, not `userType`.** A guest's user principal name carries the Entra marker `#EXT#` (`jane_contoso.com#EXT#@yourtenant.onmicrosoft.com`). `userType` states it outright but requires `User.Read.All`, which is not consented and is not worth a scope request for a label - live testing on 2026-08-13 confirmed it comes back `null` for every user on the current scope set. *Ceiling: someone genuinely external holding a full member account reads as a colleague.*

</tool>

<tool name="send-direct-message">

#### send-direct-message

Three Graph calls behind one tool: `GET /users?$search=` (`User.ReadBasic.All`) → `GET /me/chats?$filter=chatType eq 'oneOnOne'&$expand=members` (`Chat.ReadBasic`) → `POST /chats` only if needed (`Chat.Create`) → `POST /chats/{id}/messages` (`ChatMessage.Send`).

**Parameters:** `to` (required - name or email), `message` (required), `format?` (default `markdown`)

The three steps are deliberately not exposed separately: splitting them puts the burden of not creating duplicate threads on the caller.

**Resolution contract** - `resolveDirectoryUser()`, shared with @-mentions:

| Input resolves to | Behaviour |
|-------------------|-----------|
| No match | Error naming the query, suggesting a full name, email or UPN |
| One colleague | Resolved |
| Several, one exact on `mail`, `userPrincipalName` or full `displayName` | The exact match wins |
| Several, no single exact match | Error listing up to 10 candidates, each marked when it is a guest. **Nothing is sent.** |
| One guest, named by anything but their address | **Error. Nothing is sent.** Re-run with the exact `mail` or `#EXT#` UPN. |
| One guest, named by their exact address | Resolved |
| The signed-in user themselves | **Error. Nothing is sent.** There is no one-on-one chat with yourself. |

The guest rule is separate from the ambiguity rule and does not follow from it: a first name matching exactly one supplier and no colleague *is* unambiguous, so before `beta.9` it resolved cleanly and sent a message to a stranger at another company with nothing said about it. It is an error rather than a warning because the caller is usually an agent, and a warning printed after the message has gone is not a guard.

**Addressing yourself is refused.** The chat lookup matches on "some member holds this id", which is correct for anybody else and wrong for the signed-in user, who is a member of *every* one-on-one chat they have - so their own id matched whichever chat came back first and the message went to that colleague silently. Confirmed live on 2026-08-14. `sendDirectMessage` now refuses, and `findOneOnOneChat` returns null for the signed-in user so the same mistake cannot return through another caller. Do not smoke-test this tool by messaging yourself.

**Two guards against duplicate chats.** The lookup runs first so the result can honestly report `chatExisted`. The backstop is Graph: only one one-on-one chat can exist between two people, and `POST /chats` returns the existing one rather than creating a second. A missed lookup therefore costs an inaccurate `chatExisted` label, never a duplicate thread - which is why the walk is bounded at `CHAT_LOOKUP_MAX_PAGES` (5) × `CHAT_PAGE_SIZE` (50) = 250 chats.

</tool>

</tool-group>

<tool-group name="search-and-delta">

### Search and Delta Tools

<tool name="search-messages">

#### search-messages

`POST /search/query`, `entityTypes: ["chatMessage"]`, header `Prefer: include-unknown-enum-members`.

**Parameters:** `query` (required), `top?` (1-50, default 20), `from?` (zero-based offset)

Spans channel messages **and** chat messages in one call. Five shape traps, all pinned by tests in `src/services/__tests__/search-service.test.ts`:

1. **`chatMessage` is not in the v1.0 `entityType` enum.** Without the `Prefer` header Graph rejects the request outright rather than treating the value as a forward-compatible member.
2. **Hits deliver the sender as `from.emailAddress.name`/`.address`**, not the `from.user.displayName` shape the message endpoints use. Passing a hit through `toMessageInfo()` renders every result as an unattributed "Unknown", which reads like a permission failure rather than a mapping bug. `SearchService` has its own mapping path.
3. **A hit's deep link is `webLink`, not `webUrl`.** Every other message endpoint in Graph says `webUrl`; a search hit does not. Reading the wrong property is silent - it is simply absent - so through `beta.8` every hit came back linkless with nothing to say why, and the renderer did not print the field at all. Both halves fixed in `beta.9`; `webUrl` is retained as a fallback.
4. **`channelIdentity.teamId` is not always the group id the read endpoints accept.** A private-channel hit carries that channel's own backing group, and `GET /teams/{that}` answers `Group ID '...' is not found` - an error that reads like a permission or deletion problem rather than a wrong argument. `confirmChannelTeams()` checks each channel hit's team against `/me/joinedTeams` (one call, settles the ordinary case) and only walks channels for a hit that fails it, stopping as soon as every unplaced channel is found. A hit that still cannot be placed **loses the field** rather than keeping a value no read will accept. *Ceiling: `MAX_TEAM_SCAN` (20) teams walked.*
5. **Every hit carries both `chatId` and `channelIdentity`, whichever kind it is.** A chat hit repeats its chat id in `channelIdentity.channelId`; a channel hit repeats its channel id in `chatId`. Only `channelIdentity.teamId` is exclusive to a channel hit, so it is the discriminator - `hit.channelId` is not. Using it ran every chat hit through `confirmChannelTeams()`, which cannot place a chat: a `listChannels` call per joined team on any search returning one, and the hit rendered as a channel whose team was unidentifiable while its `chatId` was valid and readable throughout. Confirmed live on 2026-08-14, where half an eight-hit sample were chats and all four were mislabelled. *Ceiling: a channel hit arriving with no `teamId` would read as a chat; not observed, since a private channel's `teamId` is present but wrong rather than missing.*

**Permission note.** The Graph reference lists `Chat.Read` for this entity type, which is *not* consented. Graph does not enforce that list literally - live testing on 2026-08-12 returned 200 with real hits on `Chat.ReadWrite` alone. This tool is built on the observed behaviour rather than the documented table, so if Graph ever tightens enforcement it is the first tool to break, and the fix is a scope request, not a code change.

`total` is Graph's estimate over the whole matching set, so output reads "20 of about 340" rather than implying the page is the answer. `<c0>` hit-highlight markers are stripped from summaries. The tool parameter is `top` for consistency with every other read in the package; the wire field stays `size`, which is what `/search/query` accepts.

</tool>

<tool name="get-channel-messages-delta">

#### get-channel-messages-delta

`GET /teams/{teamId}/channels/{channelId}/messages/delta` - delegated `ChannelMessage.Read.All`.

**Parameters:** `teamId?`, `channelId?`, `deltaLink?`, `maxPages?` (default 10)

**A cold start is expensive, and that is a Graph constraint rather than a choice.** `$deltatoken=latest` is not honoured on this endpoint, so the only route to a usable `deltaLink` is to page to the end of the channel's history once. `maxPages` bounds that walk, and a truncated walk returns **no deltaLink at all** - one taken from a partial walk would silently skip every message beyond the cut, which is worse than having none. Truncation is stated in the output rather than hidden.

`/beta/` also returns 200 and additionally exposes `hasReplies`. The v1.0 response is undocumented but real, so it is read defensively. Verified live 2026-08-13: a cold start returned a `deltaLink`, and replaying it after one new post returned exactly that message and nothing else.

</tool>

</tool-group>

<tool-group name="group-chats">

### Group Chat Tools

`GroupChatService` (`src/services/group-chat-service.ts`) shares `TeamsService`'s authenticated Graph client and resolves people through `resolveDirectoryUser()`, so the ambiguity and guest rules of `send-direct-message` hold for every name.

<tool name="send-group-message">

#### send-group-message

`GET /users?$search=` per person (`User.ReadBasic.All`) → `GET /me/chats?$filter=chatType eq 'group'&$expand=members,lastMessagePreview&$orderby=lastMessagePreview/createdDateTime desc` (`Chat.ReadBasic`) → `POST /chats` only if needed (`Chat.Create`) → `POST /chats/{id}/messages` (`ChatMessage.Send`).

**Parameters:** `to` (required, 2-20 names or emails), `message` (required), `topic?`, `format?` (default `markdown`)

- **All-or-nothing resolution.** Every recipient and every @-mention resolves before anything is created. One failure means no chat and no message, and the error lists each failing name with its reason.
- **Graph does not deduplicate group chats.** `POST /chats` with `chatType: group` always creates a new chat, so the service reuses the most recently active group chat whose members are exactly the caller plus the recipients. Exact, not "contains": one extra or one missing person is a different audience. The filter is applied after paging, so 10 pages of 50 cover the 500 most recent chats of every type; a miss beyond that creates a duplicate. Expanded members cap at 25. Verified live 2026-09-29 against three real group chats, including a topic match and a one-person-short list that matched nothing.
- **Topic:** omitted, any exact-membership group chat is reused; given, only one of that name (case-insensitive), else a new named chat.
- **Roles:** `guest` for an in-tenant guest (`#EXT#` UPN), as Graph requires; `owner` for everyone else, the caller included.
- The caller is added automatically; naming yourself or someone twice is ignored; fewer than two others is refused.

**Create and send verified live 2026-09-29:** a message to two colleagues started a new group chat holding exactly the three people, all `owner`, with the message in it, and the lookup then found that chat from its member list, so a repeat send reuses it. `add-chat-member` was verified live the same day: a colleague added with the default `shareHistory: "none"` came back as an `owner` whose `visibleHistoryStartDateTime` was the moment of adding, so the message already in the chat stayed hidden from them. The `"all"` and day-count forms have not been sent live.

</tool>

<tool name="add-chat-member">

#### add-chat-member

`GET /chats/{id}?$expand=members` (`Chat.ReadBasic`) → `POST /chats/{id}/members` (`ChatMember.ReadWrite`; `Chat.ReadWrite` is higher).

**Parameters:** `chatId` (required), `person` (required), `shareHistory?` (`"none"` default, `"all"`, or 1-365 days)

- **A one-on-one chat is refused before anything is resolved or posted**: it cannot take a third person. The error points at `send-group-message`. Verified live.
- **Already a member** is reported with no POST.
- **History:** `"none"` omits `visibleHistoryStartDateTime`, which Graph documents as sharing no history; `"all"` sends `0001-01-01T00:00:00Z`; a number of days sends that far back. Validated before any call.
- **Roles** as for `send-group-message`.

</tool>

</tool-group>

<tool-group name="attachments">

### Attachment Tools

`AttachmentService` (`src/services/attachment-service.ts`) shares `TeamsService`'s authenticated Graph client, like the other services.

<tool name="download-message-attachments">

#### download-message-attachments

**Parameters:** `messageId` (required), `chatId?` (a chat message; omit for a channel), `teamId?`, `channelId?`, `replyId?` (a reply in a channel thread; refused with `chatId`, since chats have no thread replies), `outputDir?`

Saves every inline image and file attachment of one message and returns the absolute path of each. A message holds the two kinds in unrelated places, so each has its own route:

| Kind | Where it lives | Route | Scope |
|------|----------------|-------|-------|
| Pasted image or screenshot | Graph `hostedContents`, referenced by `<img src>` in the body | `GET {src}` as a raw response | `Chat.ReadWrite` (chat) or `ChannelMessage.Read.All` (channel) - the same as the message |
| Shared file of any type | `reference` entry in `attachments[]`; the file sits in the sender's OneDrive (chats) or the team's SharePoint (channels) | `GET /shares/u!{base64url(contentUrl)}/driveItem`, then fetch its `@microsoft.graph.downloadUrl` | `Files.ReadWrite`, `Files.ReadWrite.All` or `Sites.ReadWrite.All` - Graph documents no read-only form for `/shares`. **Not requested**, see below |

**The files scope is deliberately absent from `DEVICE_CODE_SCOPES`**, for the same reason as `ChannelMessage.ReadWrite`: Entra returns every admin-consented scope in `scp` regardless of what MSAL requests, so a registration that has one works with no code change, and requesting one on a registration that has not would fail at **sign-in** and take every tool down. Without it, images still download and each file is reported as failed with the scope named. The tool only makes GETs, so the write half of the scope is never exercised, but it is a broad grant: a reviewer consenting it for this tool is consenting write access to every site the user can reach. Verified live 2026-09-29 on a registration consented `Sites.ReadWrite.All`: chat files in the sender's OneDrive and channel files in a team site both downloaded byte-exact.

**The Graph token only ever goes to `graph.microsoft.com`.** An image `src` is fetched with the token only when its host is exactly that (a lookalike such as `graph.microsoft.com.example` is not); anything else - a sticker, an external picture - is reported as skipped. A file's bytes come from the pre-authenticated, short-lived download URL, fetched with no `Authorization` header. `/shares` is only called for a `sharepoint.com` URL; a link elsewhere is skipped as "a link, not a file".

**Three outcomes per item, and one item failing never stops the rest:**

- **downloaded** - saved, with its path, size and content type.
- **skipped** - not a file: a quoted reply (`messageReference`), a forwarded message, a card, a plain link, a folder, a page. Nothing went wrong.
- **failed** - should have downloaded and did not. A 403 from `/shares` cannot say whether the user lacks access to the file or the registration lacks the scope, so the reason names both - and not the package's usual "re-authenticate" advice, which is wrong for either. Observed live: a file linked from a colleague's personal OneDrive into a channel returned 403 `accessDenied` while files beside it downloaded.

**Raw responses do not throw.** `responseType(ResponseType.RAW)` hands back the `Response` whatever its status, so a 404 on a hosted image arrives as `ok: false` rather than an exception; the service checks `ok` itself. Confirmed live.

**Where files land.** `outputDir` if given, created if missing; otherwise `{os.tmpdir()}/mcp-teams-attachments/{messageId}/`, which keeps attachments - often confidential - out of repos and cloud-synced folders. The folder is created `0700` and each file `0600`. **An existing file is never overwritten**: a clash becomes `Report (2).pdf`, and the write uses the `wx` flag so a file appearing between the check and the write still is not clobbered. A name comes from whoever sent the message, so its directory components are stripped (`../../x` saves as `x`) and leading dots removed. A partly written file is deleted on failure.

Images are named `image-1.png`, `image-2.jpg` from the response's `content-type`; files keep the name the drive item carries.

</tool>

<feature name="outbound-attachments">

#### Sending files with a message (`attachments` on the five send tools)

`send-channel-message`, `reply-to-message`, `send-chat-message`, `send-direct-message` and `send-group-message` take an optional `attachments: string[]` of local paths (at most 10); the CLI flag is `-a, --attach <paths...>`. The files arrive as file cards on the same message, not after it. Logic: `src/services/outbound-attachments.ts`, shared by all five paths through `messagePayload()`.

**Graph has no "attach" field.** A Teams file is a file in OneDrive or SharePoint plus a `reference` attachment, so each send is three steps:

| Step | Chat (1:1, group, `send-chat-message`) | Channel (post or reply) |
|------|------|---------|
| Upload | `POST /me/drive/root:/Microsoft Teams Chat Files/{name}:/createUploadSession`, the folder the Teams client uses | `GET /teams/{t}/channels/{c}/filesFolder`, then `POST /drives/{d}/items/{folder}:/{name}:/createUploadSession` |
| Share | `POST /drives/{d}/items/{id}/invite` to every other chat member: `roles: ["read"]`, `requireSignIn: true`, `sendInvitation: false`, recipient by `email`, else `objectId` | none - channel members already have access to the channel folder |
| Post | body ends with `<attachment id="{guid}"></attachment>`; `attachments[]` carries `{ id, contentType: "reference", contentUrl: webUrl, name }` | same |

- **The id is the GUID inside the driveItem's `eTag`** (`"{GUID},1"`), and the tag and the array entry must carry the same one.
- **Every upload uses an upload session**, whatever the size, so there is one code path. `conflictBehavior: rename` means a clash becomes `name 1.docx`, never an overwrite. Bytes go in 10 MiB chunks (a multiple of 320 KiB, as Graph requires) to the session's pre-authenticated `uploadUrl` with **no** `Authorization` header; the item is then read back for its `eTag` and `webUrl`.
- **A text-format body is escaped and promoted to HTML**, because the `<attachment>` tag only works in an HTML body - the same rule mentions follow.
- **Order: every path is checked before anything happens.** `checkAttachmentPaths()` runs first in each send, through the same `assertSafeLocalFile` guard the `outlook` and `sharepoint` packages use (copied to `src/local-file-guard.ts`): inside the home folder, no hidden segment, not `~/Library`/`~/AppData`, no credential-shaped name, no hard links, not empty. One refused path means no chat is created, nothing is uploaded and nothing is sent.
- **A failed upload or share posts nothing.** The error names what failed, says "Nothing was sent", lists any files already uploaded (they stay in the folder), and on a 401/403 names the files permission.
- The tool result lists each attached file with its size, its link and, for a chat, how many members it was shared with.

**Permission.** Upload and invite need `Files.ReadWrite`, `Files.ReadWrite.All` or `Sites.ReadWrite.All`; `filesFolder` also accepts the read forms. None is in `DEVICE_CODE_SCOPES`, for the reason given under download above: a consented one arrives in `scp` anyway. Confirmed 2026-10-07 that a live token on a registration consented `Sites.ReadWrite.All` (no `Files.*`) carries it and can read the sender's `Microsoft Teams Chat Files` folder.

**Not yet proven live:** that Graph and the Teams client accept the posted message shape, and that a recipient opens the file without a request-access step. The request shapes follow the Graph v1.0 references and are pinned by `src/services/__tests__/outbound-attachments.test.ts` across all five paths; one live send per surface is the remaining check.

</feature>

</tool-group>

<unsupported-operations>

## Not Implemented

### Permanent exclusions

| Operation | Reason |
|-----------|--------|
| `edit-channel-message` | Editing a channel message's content is `PATCH /teams/{t}/channels/{c}/messages/{m}`, whose delegated permission is `ChannelMessage.ReadWrite` or `Group.ReadWrite.All` - neither consented. The consented `ChannelMessage.Edit` has no published Graph method, so requesting it would widen the token without buying a capability. |
| Message deletion | No delete or soft-delete tool on any surface. Nothing this package writes can be removed by it. |
| Team/channel administration | Out of scope by design: no creating channels, no managing members, no changing team settings. |

</unsupported-operations>

</tool-reference>

<adaptive-card-templates>

## Adaptive Card Templates

**File:** `packages/teams/src/cards/templates.ts`

All templates produce an `AdaptiveCard` at schema version `1.4`. The `npmUrl` defaults to `https://www.npmjs.com/package/{packageName}` if not provided.

<template name="release-announcement">

### release-announcement

Container style: `emphasis` (neutral blue accent).

Body:
1. Container (emphasis) - header: "🚀 New Release: {packageName} v{version}"
2. TextBlock - summary text
3. FactSet - Version, Released, Type
4. TextBlock - "**Changes:**" (bold label)
5. TextBlock - changes content

Actions: "View Release Notes" (if `releaseNotesUrl` provided) + "npm Package"

</template>

<template name="beta-release">

### beta-release

Container style: `warning` (orange/yellow).

Body:
1. Container (warning) - header: "🧪 Beta Release: {packageName} v{version}"
2. TextBlock - "⚠️ **This is a pre-release version for testing purposes.**" (color: warning)
3. TextBlock - summary text
4. FactSet - Version, Released, Type (hardcoded as "Beta Release")
5. TextBlock - "**Changes:**"
6. TextBlock - changes content
7. TextBlock - "Install with: `npm install {packageName}@beta`"

Actions: "View Release Notes" (if provided) + "npm Package (Beta)"

</template>

<template name="hotfix">

### hotfix

Container style: `attention` (red).

Body:
1. Container (attention) - header: "🔥 Hotfix: {packageName} v{version}" (color: attention)
2. TextBlock - "🚨 **Critical fix - please update immediately.**" (color: attention)
3. TextBlock - summary text
4. FactSet - Version, Released, Type (hardcoded as "Hotfix")
5. TextBlock - "**Fixed Issues:**"
6. TextBlock - changes content

Actions: "View Details" (if `releaseNotesUrl` provided) + "Update Now"

</template>

</adaptive-card-templates>

<error-handling>

## Error Handling

All tools return `isError: true` in the MCP response on failure.

<error-table name="authentication">

### Authentication Errors

| Error message | Cause | Resolution |
|---------------|-------|------------|
| `Not authenticated to Microsoft Teams` | No token, no pending flow | Call `authenticate` tool |
| `Authentication in progress` | Device-code pending | Complete sign-in in browser |
| `Token has expired` | Stored token past expiry | Call `authenticate` again |
| `Client secret is required for client-credentials auth mode` | `TEAMS_CLIENT_SECRET` missing | Set env var |
| `TEAMS_CLIENT_ID is required` | Missing env var | Register Azure AD app, set env var |
| `TEAMS_TENANT_ID is required` | Missing env var | Set tenant ID env var |

</error-table>

<error-table name="graph-api">

### Graph API Errors

| HTTP Status | Cause | Resolution |
|-------------|-------|------------|
| 401 | Invalid or expired token | Re-authenticate |
| 403 | Insufficient permissions | Verify API permissions + admin consent |
| 404 | Team or channel ID not found | Use `list-teams`/`list-channels` to find valid IDs |
| 429 | Rate limited by Microsoft Graph | Implement retry with backoff |

</error-table>

<error-table name="team-channel-id">

### Team/Channel ID Errors

| Error message | Cause | Resolution |
|---------------|-------|------------|
| `Team ID is required. Either provide teamId parameter or set TEAMS_DEFAULT_TEAM_ID` | No teamId and no default | Pass `teamId` or set env var |
| `Channel ID is required. Either provide channelId parameter or set TEAMS_DEFAULT_CHANNEL_ID` | No channelId and no default | Pass `channelId` or set env var |

These errors originate from `getTeamId()` / `getChannelId()` helper methods in `TeamsService`.

</error-table>

</error-handling>

<implementation-details>

## Implementation Details

<detail name="graph-client-initialization">

### Graph Client Initialization

A fresh Graph client is created per request with the current access token:

```typescript
private async getGraphClient(): Promise<Client> {
  const token = await this.getAccessToken();
  this.graphClient = Client.initWithMiddleware({
    authProvider: {
      getAccessToken: async () => token,
    },
  });
  return this.graphClient;
}
```

This ensures the token is always fresh before each API call.

</detail>

<detail name="token-refresh-buffer">

### Token Refresh Buffer

A 5-minute buffer is applied to all token expiration checks:

```typescript
this.tokenExpirationTime = expiresOn.getTime() - 5 * 60 * 1000;
```

This applies to both in-memory tokens (client-credentials) and disk-cached tokens (device-code). The `getAccessToken()` method checks `tokenExpirationTime > Date.now()` - the buffer ensures tokens are proactively refreshed before they actually expire.

</detail>

<detail name="pending-auth-race">

### Pending Auth Race Condition (Device Code)

When a tool other than `authenticate` needs a token and a device-code flow is in progress, `getTokenDeviceCode()` uses:

```typescript
const result = await Promise.race([
  this.pendingAuth.promise,
  new Promise<AuthResult>((resolve) =>
    setTimeout(() => resolve({ status: "timeout", message: "Still waiting..." }), 2000)
  ),
]);
```

The 2-second race allows for the case where the user completed sign-in between the `authenticate` call and the next tool call. If still pending after 2 seconds, a helpful error is thrown that includes the current `verificationUri` and `userCode`.

</detail>

<detail name="dependencies">

### Dependencies

| Package | Purpose |
|---------|---------|
| `@azure/msal-node` | MSAL authentication (device-code + client-credentials) |
| `@microsoft/microsoft-graph-client` | Microsoft Graph API HTTP client |
| `marked` | Markdown to HTML conversion |
| `dompurify` | HTML sanitization (XSS protection) |
| `jsdom` | DOM environment required by DOMPurify in Node.js |
| `zod` | Input validation for tool parameters |
| `commander` | CLI framework |

</detail>

</implementation-details>

<cli-architecture>

## CLI Architecture

The CLI reuses `TeamsService` via the same `ServiceContext` pattern as the MCP server.

### File Structure

```
packages/teams/src/
  cli.ts                      # Entry point (#!/usr/bin/env node)
  context-factory.ts          # createServiceContext() for CLI (mirrors index.ts)
  cli/
    output.ts                 # Cache dir: .mcp-teams-cache
    commands/
      index.ts                # registerAllCommands() aggregator
      auth-commands.ts        # auth login/status/logout
      message-commands.ts     # list-teams, list-channels, send-message, send-card
      read-commands.ts        # reads, replies, chats, reactions
      attachment-commands.ts  # download-message-attachments
      group-chat-commands.ts  # send-group-message, add-chat-member
```

### Command Groups

| Group | Commands | Corresponding MCP tools |
|-------|----------|------------------------|
| `auth` | `login`, `status`, `logout` | `authenticate`, `auth-status`, `logout` |
| (root) | `list-teams` | `list-teams` |
| (root) | `list-channels <teamId>` | `list-channels` |
| (root) | `send-message <message>` | `send-channel-message` |
| (root) | `send-card` | `send-adaptive-card` |
| (root) | `get-channel-messages` | `get-channel-messages` |
| (root) | `get-message-replies <messageId>` | `get-message-replies` |
| (root) | `reply-to-message <messageId> <message>` | `reply-to-message` |
| (root) | `list-chats` | `list-chats` |
| (root) | `get-chat-messages <chatId>` | `get-chat-messages` |
| (root) | `send-chat-message <chatId> <message>` | `send-chat-message` |
| (root) | `mark-chat-read <chatId>` | `mark-chat-read` |
| (root) | `react-to-channel-message <messageId>` | `react-to-channel-message` |
| (root) | `react-to-chat-message <chatId> <messageId>` | `react-to-chat-message` |
| (root) | `find-user <query>` | `find-user` |
| (root) | `send-direct-message <to> <message>` | `send-direct-message` |
| (root) | `search-messages <query>` | `search-messages` |
| (root) | `get-channel-messages-delta` | `get-channel-messages-delta` |
| (root) | `download-message-attachments <messageId>` | `download-message-attachments` |
| (root) | `send-group-message <message> --to <people...>` | `send-group-message` |
| (root) | `add-chat-member <chatId> <person>` | `add-chat-member` |

`auth login` blocks until the device-code sign-in resolves and exits non-zero if it does not complete - unlike the MCP `authenticate` tool, which returns as soon as the code is issued and lets a later `auth-status` pick up the outcome. A CLI that returned early would exit 0 whether or not sign-in ever happened.

### Tool-to-CLI Parameter Mapping

| MCP parameter | CLI equivalent |
|---------------|----------------|
| `teamId` (optional) | `-t, --team-id <id>` |
| `channelId` (optional) | `-c, --channel-id <id>` |
| `message` (required) | positional `<message>` |
| `format` (optional) | `-f, --format <format>` |
| `importance` (optional) | `-i, --importance <level>` |
| `template` (optional) | `--template <name>` |
| `card` (raw JSON) | `--card-file <path>` (reads from file) |
| `templateData.packageName` | `--package-name <name>` |
| `templateData.version` | `--version <ver>` |
| `templateData.summary` | `--summary <text>` |
| `templateData.date` | `--date <date>` |
| `templateData.releaseType` | `--release-type <type>` |
| `templateData.changes` | `--changes <text>` |
| `templateData.releaseNotesUrl` | `--release-notes-url <url>` |
| `templateData.npmUrl` | `--npm-url <url>` |

Note: The CLI `send-card` command accepts raw Adaptive Card JSON via `--card-file <path>` (reads from disk) rather than inline JSON, which avoids shell escaping issues.

### CLI Usage Examples

```bash
# Check auth status
mcp-teams-cli auth status

# Start device-code login
mcp-teams-cli auth login

# List teams
mcp-teams-cli list-teams

# List channels in a team
mcp-teams-cli list-channels abc123-def456-...

# Send a markdown message (uses default team/channel if env vars set)
mcp-teams-cli send-message "## Build Complete\n\nDeployment to **staging** finished."

# Send with explicit team/channel and high importance
mcp-teams-cli send-message "Urgent update" \
  -t abc123-team-id \
  -c 19:xyz@thread.tacv2 \
  -i high

# Send a release announcement card
mcp-teams-cli send-card \
  --template release-announcement \
  --package-name "@mcp-consultant-tools/azure-devops" \
  --version "27.0.0" \
  --summary "New work item sync tools" \
  --date "2025-01-16" \
  --release-type "Minor Release" \
  --changes "- Added sync-work-item-to-file\n- Added sync-work-item-from-file" \
  --release-notes-url "https://github.com/.../releases/v27.0.0"

# Send raw Adaptive Card from file
mcp-teams-cli send-card --card-file ./my-card.json

# React to a channel message, and to a reply within its thread
mcp-teams-cli react-to-channel-message 1616965872395 --type heart
mcp-teams-cli react-to-channel-message 1616965872395 -r 1616991463150

# Remove a reaction from a chat message
mcp-teams-cli react-to-chat-message 19:561082c0f3f847a58069deb8eb300807@thread.v2 1616991463150 --remove
mcp-teams-cli react-to-chat-message 19:561082c0f3f847a58069deb8eb300807@thread.v2 1616991463150 --action remove

# JSON output (bypasses summary, writes raw JSON)
mcp-teams-cli --json list-teams

# Use custom env file
mcp-teams-cli --env-file .env.prod list-teams
```

### Global Flags

| Flag | Description |
|------|-------------|
| `--json` | Output raw JSON instead of summary |
| `--no-cache` | Skip writing JSON to cache directory |
| `--env-file <path>` | Load environment from a custom .env file |

Output: human-readable summary to stdout + full JSON cached to `.context/.mcp-teams-cache/`, **for read commands only**.

**Write commands persist nothing.** `send-message`, `send-card`, `reply-to-message`, `send-chat-message`, `mark-chat-read`, both reaction commands and `auth login`/`logout` pass `persist: false` to the `outputResult` wrapper in `cli/output.ts`. Their cached payload was only an echo of the arguments, so it had no grep value, while creating `.context/` in whatever directory the command happened to run from is a surprise - observed on a real machine as a new directory inside a cloud-synced folder, which then synced. A test asserts the absence of both the file and the `.context/` directory. Read commands still cache, because an agent greps that JSON instead of re-running the call.

This is fixed in `teams` only. The wrapper is per-package, so **every other package's CLI still caches write commands into the caller's working directory**; doing it repo-wide means editing ~20 packages and changing `core`, which warrants its own wave.

**Both reaction commands accept `--action add|remove` as well as `--remove`.** The MCP tools take `action`, the CLI grew `--remove`, and `--action` was previously rejected outright with `error: unknown option`. `--remove` wins if both are given; an `--action` value that is neither `add` nor `remove` is rejected with a named error.

</cli-architecture>

<security>

## Security Considerations

- Token file created with mode `0o600` (user read/write only); directory with `0o700`
- Token validated against current `clientId` before use - prevents cross-app token reuse
- Markdown messages sanitized via DOMPurify before sending (XSS protection)
- Never commit `TEAMS_CLIENT_SECRET` to version control - use environment variables
- For client-credentials, use least-privilege application permissions
- Rotate client secrets regularly (Azure recommends 90-day rotation)
- Device-code mode is preferable for individual developer use; client-credentials for CI/CD automation
- Sending a file (`attachments` on the send tools) checks every local path with the shared local-file guard before anything is created, uploaded or sent, shares chat files read-only with the chat's members only, and sends file bytes to the pre-authenticated upload URL with no token
- `download-message-attachments` sends the Graph token only to `graph.microsoft.com`, fetches file bytes from a pre-authenticated URL with no token, writes files `0600` in a `0700` folder, never overwrites, and strips directory components from sender-supplied names

</security>
