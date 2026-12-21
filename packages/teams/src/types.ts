/**
 * Teams MCP Server Type Definitions
 */

import type { TeamsService } from './services/teams-service.js';
import type { MessageService } from './services/message-service.js';
import type { PeopleService } from './services/people-service.js';
import type { SearchService } from './services/search-service.js';
import type { AttachmentService } from './services/attachment-service.js';
import type { UploadedAttachment } from './services/outbound-attachments.js';
import type { GroupChatService, ShareHistory } from './services/group-chat-service.js';

/**
 * Service context shared between MCP server entry points.
 * Uses lazy getters to initialize services on-demand.
 */
export interface ServiceContext {
  readonly teams: TeamsService;
  readonly messages: MessageService;
  readonly people: PeopleService;
  readonly search: SearchService;
  readonly attachments: AttachmentService;
  readonly groupChats: GroupChatService;
}

/**
 * Authentication mode for Teams service
 * - 'client-credentials': App-only auth with client secret (for automation)
 * - 'device-code': User auth via browser (for interactive use)
 */
export type AuthMode = "client-credentials" | "device-code";

/**
 * Configuration for Teams service authentication
 */
export interface TeamsConfig {
  /** Authentication mode */
  authMode: AuthMode;
  /** Azure AD tenant ID (use 'common' for device-code with any tenant) */
  tenantId: string;
  /** Azure AD application (client) ID */
  clientId: string;
  /** Azure AD client secret (required for client-credentials mode) */
  clientSecret?: string;
  /** Default team ID for sending messages (optional) */
  defaultTeamId?: string;
  /** Default channel ID for sending messages (optional) */
  defaultChannelId?: string;
}

/**
 * Adaptive Card structure for Teams messages
 */
export interface AdaptiveCard {
  type: "AdaptiveCard";
  version: string;
  body: AdaptiveCardElement[];
  actions?: AdaptiveCardAction[];
  $schema?: string;
}

/**
 * Base type for adaptive card elements
 */
export type AdaptiveCardElement =
  | TextBlock
  | Container
  | FactSet
  | Image
  | ColumnSet
  | Record<string, unknown>;

export interface TextBlock {
  type: "TextBlock";
  text: string;
  size?: "small" | "default" | "medium" | "large" | "extraLarge";
  weight?: "lighter" | "default" | "bolder";
  color?: "default" | "dark" | "light" | "accent" | "good" | "warning" | "attention";
  wrap?: boolean;
  spacing?: "none" | "small" | "default" | "medium" | "large" | "extraLarge";
}

export interface Container {
  type: "Container";
  items: AdaptiveCardElement[];
  style?: "default" | "emphasis" | "good" | "attention" | "warning" | "accent";
}

export interface FactSet {
  type: "FactSet";
  facts: Array<{ title: string; value: string }>;
}

export interface Image {
  type: "Image";
  url: string;
  size?: "auto" | "stretch" | "small" | "medium" | "large";
  altText?: string;
}

export interface ColumnSet {
  type: "ColumnSet";
  columns: Array<{
    type: "Column";
    width?: string | number;
    items: AdaptiveCardElement[];
  }>;
}

export interface AdaptiveCardAction {
  type: "Action.OpenUrl" | "Action.Submit" | "Action.ShowCard";
  title: string;
  url?: string;
  data?: Record<string, unknown>;
}

/**
 * Data for release announcement card template
 */
export interface ReleaseTemplateData {
  /** Package name (e.g., "@mcp-consultant-tools/azure-devops") */
  packageName: string;
  /** Version string (e.g., "27.0.0") */
  version: string;
  /** Brief summary of the release */
  summary: string;
  /** Release date (e.g., "2025-01-16") */
  date: string;
  /** Type of release (e.g., "Minor Release", "Patch", "Beta") */
  releaseType: string;
  /** Markdown list of changes */
  changes: string;
  /** URL to release notes (optional) */
  releaseNotesUrl?: string;
  /** URL to npm package (optional, auto-generated if not provided) */
  npmUrl?: string;
}

/**
 * Available card templates
 */
export type CardTemplate = "release-announcement" | "beta-release" | "hotfix";

/**
 * Message importance levels
 */
export type MessageImportance = "normal" | "high" | "urgent";

/**
 * Message format types
 */
export type MessageFormat = "text" | "markdown";

/**
 * Team info returned from Graph API
 */
export interface TeamInfo {
  id: string;
  displayName: string;
  description?: string;
}

/**
 * Channel info returned from Graph API
 */
export interface ChannelInfo {
  id: string;
  displayName: string;
  description?: string;
  membershipType?: "standard" | "private" | "shared";
}

/**
 * Result of sending a message
 */
export interface SendMessageResult {
  messageId: string;
  webUrl?: string;
  /** Files sent with the message, with the link each one landed at. Empty when none. */
  attachments?: UploadedAttachment[];
}

/**
 * A message read from a channel or chat, rendered for a human reader.
 * `id` is retained because it is what a reply or reaction call needs next.
 */
export interface MessageInfo {
  id: string;
  createdDateTime: string;
  lastModifiedDateTime?: string;
  /** Display name of the sender, or a bot/system label when there is no user. */
  authorName: string;
  /** AAD user id of the sender when available - usable for @-mentions. */
  authorId?: string;
  /** Body flattened to readable plain text. */
  text: string;
  /** Number of replies, when the caller asked for it via $expand. */
  replyCount?: number;
  importance?: string;
  /** "message", "systemEventMessage", etc. */
  messageType?: string;
  webUrl?: string;
  /** Set when the message was deleted; body will be empty. */
  isDeleted?: boolean;
  /**
   * Graph sent an eventDetail for this message, i.e. it is a system event.
   * Used to suppress the placeholder messageType Graph pairs with those.
   */
  hasEventDetail?: boolean;
  /** Emoji reactions on the message, in the order Graph returns them. Absent when there are none. */
  reactions?: MessageReaction[];
}

/**
 * One emoji reaction on a message, as Graph reports it on a read.
 *
 * Graph v1.0 sends the emoji itself in reactionType ("👍", not "like") and the
 * friendly name separately ("Like"). It sends the reacting user's id but leaves
 * their displayName null, so the name is resolved afterwards and can be missing.
 */
export interface MessageReaction {
  /** The emoji character, e.g. "👍". For a custom emoji, whatever Graph sent. */
  emoji: string;
  /** Graph's friendly name, e.g. "Like". */
  name?: string;
  userId?: string;
  userName?: string;
  createdDateTime?: string;
}

/**
 * Reaction types accepted by Graph v1.0 setReaction/unsetReaction.
 */
export type ReactionType = "like" | "angry" | "sad" | "laugh" | "heart" | "surprised";

/**
 * One member of a chat, from Graph's aadUserConversationMember.
 */
export interface ChatMemberInfo {
  name: string;
  email?: string;
  tenantId?: string;
  userId?: string;
  /** Not an Entra user: "personal account" (a Microsoft account) or "anonymous guest". */
  kind?: string;
  /** Graph's member roles, when it sent any: "owner", or "guest" for a B2B guest. */
  roles?: string[];
  /**
   * From another organisation: a home tenant other than the configured one, or
   * the guest role. Absent when neither can be judged (the configured tenant is
   * not a tenant id, and the member is not a guest).
   */
  external?: boolean;
}

/**
 * A chat (1:1, group, or meeting) the signed-in user is part of
 */
export interface ChatInfo {
  id: string;
  topic?: string;
  chatType: string;
  /** Display names of members, when expanded. Graph caps this at 25 per chat. */
  memberNames?: string[];
  /**
   * The same members with their identity, when expanded: email (absent when
   * Graph sends null) and home tenant id. A member whose tenant differs from the
   * signed-in user's is from another organisation - a guest or external user.
   */
  members?: ChatMemberInfo[];
  /**
   * When the last message in the chat was sent. This is the property the list
   * is ordered by, so it is the one worth showing a reader.
   */
  lastMessageDateTime?: string;
  /**
   * When the chat itself last changed (topic, membership) - NOT when anyone
   * last spoke in it. Kept because it is real, but do not present it as
   * activity: it can sit weeks behind lastMessageDateTime.
   */
  lastUpdatedDateTime?: string;
  webUrl?: string;
}

/**
 * Options common to the message-read tools
 */
export interface MessageReadOptions {
  /** Number of messages to return. Defaults to 20. */
  top?: number;
  /** Only messages modified at or after this ISO-8601 timestamp. */
  since?: string;
  /** Only messages modified before this ISO-8601 timestamp. */
  until?: string;
}

/**
 * Result of an incremental channel read.
 */
export interface ChannelDeltaResult {
  /** Messages created or changed since the supplied deltaLink. */
  messages: MessageInfo[];
  /**
   * Token URL to pass to the next call to get only what changes after this point.
   * Absent when the walk was truncated - a deltaLink from a partial walk would
   * silently skip everything beyond the cut.
   */
  deltaLink?: string;
  pagesFetched: number;
  /** The page budget ran out before the walk completed. */
  truncated: boolean;
}

/**
 * A directory user resolved via User.ReadBasic.All.
 * `id` is the AAD object id - what chat creation and @-mentions need.
 */
export interface UserInfo {
  id: string;
  displayName: string;
  userPrincipalName?: string;
  mail?: string;
  jobTitle?: string;
}

/**
 * Result of sending a direct message, including how the chat was resolved.
 * `chatExisted` distinguishes "posted into your existing thread" from
 * "opened a new one", which is the difference a reader cares about.
 */
export interface DirectMessageResult extends SendMessageResult {
  chatId: string;
  chatExisted: boolean;
  recipient: UserInfo;
}

/**
 * Result of a message sent to several people at once.
 */
export interface GroupMessageResult extends SendMessageResult {
  chatId: string;
  /** False when a new group chat was created for this message. */
  chatExisted: boolean;
  recipients: UserInfo[];
  topic?: string;
}

/**
 * Result of adding a person to a chat.
 */
export interface AddChatMemberResult {
  chatId: string;
  member: UserInfo;
  added: boolean;
  alreadyMember: boolean;
  history: ShareHistory;
}

/**
 * One hit from a message search.
 *
 * Search hits do NOT carry the `from.user.displayName` shape the message
 * endpoints return - the sender arrives as `from.emailAddress` - so this is
 * mapped on its own path rather than through toMessageInfo.
 */
export interface MessageSearchHit {
  id: string;
  /** Sender display name, from the hit's emailAddress block. */
  authorName: string;
  authorAddress?: string;
  createdDateTime?: string;
  /** Graph's own summary of the hit, with search terms marked. */
  summary?: string;
  /** Body as readable plain text, when the hit carried one. */
  text?: string;
  /** Set when the hit came from a channel rather than a chat. */
  teamId?: string;
  channelId?: string;
  chatId?: string;
  webUrl?: string;
}

/**
 * A page of message search results.
 */
export interface MessageSearchResult {
  hits: MessageSearchHit[];
  /** Graph's estimate of the total matching set, which can exceed hits.length. */
  totalMatches?: number;
  moreResultsAvailable: boolean;
}

/**
 * The signed-in user's identity (from /me, via User.Read)
 */
export interface MeInfo {
  id: string;
  displayName: string;
  userPrincipalName: string;
}

/**
 * Authentication status for device-code flow
 */
export type AuthStatus =
  | "authenticated"      // Valid token exists
  | "not_authenticated"  // No token, needs to authenticate
  | "pending"            // Device code flow in progress
  | "expired";           // Token expired, needs re-authentication

/**
 * Authentication status response
 */
export interface AuthStatusResponse {
  status: AuthStatus;
  authMode: AuthMode;
  /**
   * When the current access token lapses. It renews silently from the cached
   * refresh token, so this is NOT when the sign-in ends. Deliberately not
   * expiresAt, which agents read as a deadline and "renewed" by logging out.
   */
  accessTokenExpiresAt?: string;
  /** True while a device-code sign-in is live: it renews itself and needs no action. */
  renewsAutomatically?: boolean;
  message: string;
}

/**
 * Device code authentication response
 */
export interface DeviceCodeResponse {
  status: "pending";
  userCode: string;
  verificationUri: string;
  message: string;
  expiresInSeconds: number;
}

/**
 * Authentication result
 */
export interface AuthResult {
  status: "authenticated" | "failed" | "timeout";
  message: string;
  expiresAt?: string;
}

/**
 * One image or file saved to disk from a message.
 */
export interface DownloadedAttachment {
  kind: "image" | "file";
  name: string;
  /** Absolute path of the saved file. */
  path: string;
  size: number;
  contentType?: string;
}

/**
 * An attachment that was left alone on purpose, or that could not be saved.
 */
export interface UndownloadedAttachment {
  name: string;
  reason: string;
}

/**
 * Result of downloading every image and file a message carries.
 */
export interface AttachmentDownloadResult {
  messageId: string;
  outputDir: string;
  downloaded: DownloadedAttachment[];
  /** Not files - quoted replies, cards, links, folders. Nothing went wrong. */
  skipped: UndownloadedAttachment[];
  /** Files or images that should have downloaded and did not. */
  failed: UndownloadedAttachment[];
}
