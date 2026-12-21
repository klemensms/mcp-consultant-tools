/**
 * Message Service - reading and replying to Teams channel messages and chats
 *
 * Shares TeamsService's authenticated Graph client rather than owning auth, so
 * there is one token cache and one sign-in for the whole package.
 *
 * Every method here is reachable on the delegated scopes consented for this app
 * registration (ChannelMessage.Read.All, ChannelMessage.Send, Chat.ReadWrite,
 * User.Read). Verified against the Graph v1.0 permission tables:
 *   channel messages / replies  -> ChannelMessage.Read.All
 *   reply to channel message    -> ChannelMessage.Send
 *   list chats / chat members   -> Chat.ReadBasic (Chat.ReadWrite is higher)
 *   chat messages               -> Chat.Read      (Chat.ReadWrite is higher)
 *   reactor names on reads      -> User.ReadBasic.All
 *   send chat message           -> ChatMessage.Send (Chat.ReadWrite is higher)
 *   markChatReadForUser         -> Chat.ReadWrite (only listed permission)
 *   channel message reactions   -> ChannelMessage.Send
 *   chat message reactions      -> Chat.ReadWrite
 *   update/softDelete chat msg  -> Chat.ReadWrite
 *   update/softDelete channel    -> ChannelMessage.ReadWrite
 *
 * ChannelMessage.ReadWrite is admin-consent gated, and it is deliberately NOT in
 * DEVICE_CODE_SCOPES. Entra returns every admin-consented scope in the token
 * regardless of what MSAL requests, so asking for it buys nothing here - while a
 * registration in someone else's tenant that has not consented it would fail at
 * SIGN-IN rather than on the call, taking the whole server down instead of one
 * tool. So the channel edit/delete methods below run on a scope the code never
 * asks for, and degrade to a clear 403 where it is absent. Do not "fix" this by
 * adding it to the array.
 *
 * ChannelMessage.Edit is also consented and grants nothing on any published
 * method - Graph rejects it. Confirmed live 2026-08-19.
 */

import type { TeamsService } from "./teams-service.js";
import { checkAttachmentPaths, messagePayload, uploadAttachments } from "./outbound-attachments.js";
import { htmlToText } from "../message-content.js";
import { buildOutboundMessage } from "../mentions.js";
import type {
  ChannelDeltaResult,
  ChatInfo,
  ChatMemberInfo,
  MessageInfo,
  MessageReaction,
  MessageReadOptions,
  ReactionType,
  SendMessageResult,
} from "../types.js";

/**
 * setReaction/unsetReaction want the Unicode emoji character in reactionType,
 * not the friendly name - posting the name returns HTTP 400 "Unicode 'like' in
 * the payload is not supported". Callers keep the names everywhere else (tool
 * schema, CLI --type, error text); they are mapped here, immediately before the
 * wire. These values are confirmed against a live tenant, not inferred from the
 * Graph reference, which documents the names. ❤️ is two code points
 * (U+2764 U+FE0F) and the variation selector is part of what was confirmed.
 */
const REACTION_EMOJI: Record<ReactionType, string> = {
  like: "👍",
  angry: "😠",
  sad: "😢",
  laugh: "😆",
  heart: "❤️",
  surprised: "😮",
};

/** Default page size for message reads - a busy channel will exhaust a context window. */
const DEFAULT_TOP = 20;

/** Graph caps $top at 50 for both channel and chat message collections. */
const MAX_TOP = 50;

/**
 * Pages a cold-start delta walk will follow before giving up.
 * Graph ignores $deltatoken=latest here, so a first call has to walk the channel's
 * whole history to reach a deltaLink; this stops a busy channel walking forever.
 */
const DEFAULT_DELTA_MAX_PAGES = 10;

export class MessageService {
  constructor(private teams: TeamsService) {}

  /**
   * Read recent messages from a channel, newest first, without their replies.
   *
   * Channel messages support only $top and $expand - no $filter or $orderby - so
   * the since/until range is applied client-side over the fetched page. Widen `top`
   * if a range returns fewer messages than expected.
   */
  async getChannelMessages(
    options: MessageReadOptions & { teamId?: string; channelId?: string } = {}
  ): Promise<MessageInfo[]> {
    const client = await this.teams.getGraphClient();
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);
    const top = clampTop(options.top);

    try {
      const response = await client
        .api(`/teams/${teamId}/channels/${channelId}/messages`)
        .top(top)
        .get();

      const messages = (response.value ?? []).map(toMessageInfo);
      return await resolveReactionNames(client, applyDateRange(messages, options));
    } catch (error) {
      throw wrapGraphError(error, "read channel messages");
    }
  }

  /**
   * Incremental channel read: everything created or changed since a previous call.
   *
   * Pass the `deltaLink` a previous call returned to get only what changed since.
   * With no deltaLink this is a cold start, and a cold start is expensive: Graph
   * does NOT honour `$deltatoken=latest` on this endpoint, so the only way to reach
   * a usable deltaLink is to page to the end of the channel's history once.
   *
   * `maxPages` bounds that walk. Stopping early is reported rather than hidden -
   * a truncated cold start returns no deltaLink at all, because a deltaLink from a
   * partial walk would silently skip every message beyond the cut.
   *
   * The v1.0 delta response is undocumented but real, so the shape is read
   * defensively.
   */
  async getChannelMessagesDelta(
    options: {
      teamId?: string;
      channelId?: string;
      deltaLink?: string;
      maxPages?: number;
    } = {}
  ): Promise<ChannelDeltaResult> {
    const client = await this.teams.getGraphClient();
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);
    const maxPages = Math.max(1, Math.floor(options.maxPages ?? DEFAULT_DELTA_MAX_PAGES));

    let nextUrl: string | undefined =
      options.deltaLink ?? `/teams/${teamId}/channels/${channelId}/messages/delta`;
    let deltaLink: string | undefined;
    const messages: MessageInfo[] = [];
    let pagesFetched = 0;

    try {
      while (nextUrl && pagesFetched < maxPages) {
        const response: any = await client.api(nextUrl).get();
        pagesFetched++;

        for (const raw of response?.value ?? []) {
          messages.push(toMessageInfo(raw));
        }

        deltaLink = response?.["@odata.deltaLink"] ?? undefined;
        nextUrl = response?.["@odata.nextLink"] ?? undefined;

        // A deltaLink ends the walk: there is nothing further to page.
        if (deltaLink) {
          break;
        }
      }
    } catch (error) {
      throw wrapGraphError(error, "read channel message delta");
    }

    const truncated = !deltaLink && Boolean(nextUrl);
    await resolveReactionNames(client, messages);

    return {
      messages,
      // Only hand back a deltaLink that actually represents a complete walk.
      deltaLink: truncated ? undefined : deltaLink,
      pagesFetched,
      truncated,
    };
  }

  /**
   * Read the replies to a single channel message.
   * Kept separate from getChannelMessages so a wide skim stays cheap.
   */
  async getMessageReplies(
    messageId: string,
    options: MessageReadOptions & { teamId?: string; channelId?: string } = {}
  ): Promise<MessageInfo[]> {
    const client = await this.teams.getGraphClient();
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);
    const top = clampTop(options.top);

    try {
      const response = await client
        .api(`/teams/${teamId}/channels/${channelId}/messages/${messageId}/replies`)
        .top(top)
        .get();

      const messages = (response.value ?? []).map(toMessageInfo);
      return await resolveReactionNames(client, applyDateRange(messages, options));
    } catch (error) {
      throw wrapGraphError(error, `read replies to message ${messageId}`);
    }
  }

  /**
   * Post a reply to an existing channel message.
   */
  async replyToMessage(
    messageId: string,
    content: string,
    options: {
      teamId?: string;
      channelId?: string;
      format?: "text" | "markdown";
      attachments?: string[];
    } = {}
  ): Promise<SendMessageResult> {
    const files = checkAttachmentPaths(options.attachments);
    const client = await this.teams.getGraphClient();
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);

    const outbound = await buildOutboundMessage(client, content, options.format);
    const uploaded = await uploadAttachments(client, files, { kind: "channel", teamId, channelId });

    try {
      const result = await client
        .api(`/teams/${teamId}/channels/${channelId}/messages/${messageId}/replies`)
        .post(messagePayload(outbound, uploaded));

      return { messageId: result.id, webUrl: result.webUrl, attachments: uploaded };
    } catch (error) {
      throw wrapGraphError(error, `reply to message ${messageId}`);
    }
  }

  /**
   * List the chats the signed-in user is part of, most recently active first.
   *
   * Member names come from $expand=members, which Graph caps at 25 members per
   * chat regardless of $top. The same expansion carries each member's email,
   * home tenant id and roles (aadUserConversationMember), so no extra call or
   * scope is needed. Those member ids are the only directory data this
   * registration can see - it cannot search users by name.
   */
  async listChats(options: { top?: number; includeMembers?: boolean } = {}): Promise<ChatInfo[]> {
    const client = await this.teams.getGraphClient();
    const top = clampTop(options.top);

    try {
      // lastMessagePreview is the property this list is ordered by, but Graph
      // does not return it unless it is expanded - so without this the caller
      // sees no timestamp for the very thing determining the order.
      const expand = options.includeMembers
        ? "members,lastMessagePreview"
        : "lastMessagePreview";

      const request = client
        .api("/me/chats")
        .top(top)
        .orderby("lastMessagePreview/createdDateTime desc")
        .expand(expand);

      const response = await request.get();

      const ownTenant = this.teams.getTenantId();
      return (response.value ?? []).map((chat: any) => {
        const members: ChatMemberInfo[] | undefined = chat.members
          ? chat.members.map((m: any) => toChatMember(m, ownTenant))
          : undefined;
        return {
        id: chat.id,
        topic: chat.topic ?? undefined,
        chatType: chat.chatType ?? "unknown",
        memberNames: members ? members.map((m) => m.name).filter(Boolean) : undefined,
        members,
        lastMessageDateTime: chat.lastMessagePreview?.createdDateTime ?? undefined,
        lastUpdatedDateTime: chat.lastUpdatedDateTime ?? undefined,
        webUrl: chat.webUrl ?? undefined,
        };
      });
    } catch (error) {
      throw wrapGraphError(error, "list chats");
    }
  }

  /**
   * Read recent messages from a chat, newest first.
   *
   * Chat messages do support server-side filtering, but only when $orderby and
   * $filter name the same property - so the range is expressed against
   * lastModifiedDateTime, the one property accepting both gt and lt.
   */
  async getChatMessages(chatId: string, options: MessageReadOptions = {}): Promise<MessageInfo[]> {
    const client = await this.teams.getGraphClient();
    const top = clampTop(options.top);

    try {
      let request = client.api(`/chats/${chatId}/messages`).top(top);

      const filters: string[] = [];
      if (options.since) {
        filters.push(`lastModifiedDateTime gt ${toGraphDate(options.since)}`);
      }
      if (options.until) {
        filters.push(`lastModifiedDateTime lt ${toGraphDate(options.until)}`);
      }

      if (filters.length > 0) {
        request = request.orderby("lastModifiedDateTime desc").filter(filters.join(" and "));
      }

      const response = await request.get();
      return await resolveReactionNames(client, (response.value ?? []).map(toMessageInfo));
    } catch (error) {
      throw wrapGraphError(error, `read messages in chat ${chatId}`);
    }
  }

  /**
   * Send a message to an existing chat. Cannot create a chat - use listChats to
   * find the id of one that already exists.
   */
  async sendChatMessage(
    chatId: string,
    content: string,
    options: { format?: "text" | "markdown"; attachments?: string[] } = {}
  ): Promise<SendMessageResult> {
    const files = checkAttachmentPaths(options.attachments);
    const client = await this.teams.getGraphClient();

    const outbound = await buildOutboundMessage(client, content, options.format);
    const uploaded = await uploadAttachments(client, files, { kind: "chat", chatId });

    try {
      const result = await client
        .api(`/chats/${chatId}/messages`)
        .post(messagePayload(outbound, uploaded));

      return { messageId: result.id, webUrl: result.webUrl, attachments: uploaded };
    } catch (error) {
      throw wrapGraphError(error, `send message to chat ${chatId}`);
    }
  }

  /**
   * Add or remove a reaction on a channel message, or on one reply within its
   * thread. Both actions run on ChannelMessage.Send and share the message path.
   */
  async reactToChannelMessage(
    messageId: string,
    options: {
      teamId?: string;
      channelId?: string;
      replyId?: string;
      reactionType?: ReactionType;
      action?: "add" | "remove";
    } = {}
  ): Promise<void> {
    const client = await this.teams.getGraphClient();
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);
    const reactionType = options.reactionType ?? "like";
    const remove = options.action === "remove";

    const messagePath = options.replyId
      ? `/teams/${teamId}/channels/${channelId}/messages/${messageId}/replies/${options.replyId}`
      : `/teams/${teamId}/channels/${channelId}/messages/${messageId}`;

    try {
      await client
        .api(`${messagePath}/${remove ? "unsetReaction" : "setReaction"}`)
        .post({ reactionType: REACTION_EMOJI[reactionType] });
    } catch (error) {
      throw wrapGraphError(
        error,
        `${remove ? "remove" : "add"} ${reactionType} reaction on message ${options.replyId ?? messageId}`
      );
    }
  }

  /**
   * Add or remove a reaction on a chat message. Runs on Chat.ReadWrite.
   */
  async reactToChatMessage(
    chatId: string,
    messageId: string,
    options: { reactionType?: ReactionType; action?: "add" | "remove" } = {}
  ): Promise<void> {
    const client = await this.teams.getGraphClient();
    const reactionType = options.reactionType ?? "like";
    const remove = options.action === "remove";

    try {
      await client
        .api(`/chats/${chatId}/messages/${messageId}/${remove ? "unsetReaction" : "setReaction"}`)
        .post({ reactionType: REACTION_EMOJI[reactionType] });
    } catch (error) {
      throw wrapGraphError(
        error,
        `${remove ? "remove" : "add"} ${reactionType} reaction on chat message ${messageId}`
      );
    }
  }

  /**
   * Mark a chat as read for the signed-in user.
   * Graph requires the caller's own AAD id and tenant in the body.
   */
  async markChatRead(chatId: string): Promise<void> {
    const client = await this.teams.getGraphClient();
    const me = await this.teams.getMe();

    try {
      await client.api(`/chats/${chatId}/markChatReadForUser`).post({
        user: { id: me.id, tenantId: this.teams.getTenantId() },
      });
    } catch (error) {
      throw wrapGraphError(error, `mark chat ${chatId} as read`);
    }
  }

  /**
   * Replace the body of a channel message, or of one reply within its thread.
   *
   * Same whole-body replacement semantics as updateChatMessage. Needs
   * ChannelMessage.ReadWrite, which the code never requests - see the note at
   * the top of this file.
   */
  async updateChannelMessage(
    messageId: string,
    content: string,
    options: {
      teamId?: string;
      channelId?: string;
      replyId?: string;
      format?: "text" | "markdown";
    } = {}
  ): Promise<void> {
    const client = await this.teams.getGraphClient();

    try {
      const outbound = await buildOutboundMessage(client, content, options.format);

      await client
        .api(this.channelMessagePath(messageId, options))
        .patch({ body: outbound.body, ...(outbound.mentions ? { mentions: outbound.mentions } : {}) });
    } catch (error) {
      throw wrapGraphError(error, `update channel message ${options.replyId ?? messageId}`);
    }
  }

  /**
   * Soft-delete a channel message, or one reply within its thread. Reversible.
   */
  async deleteChannelMessage(
    messageId: string,
    options: { teamId?: string; channelId?: string; replyId?: string } = {}
  ): Promise<void> {
    return this.setChannelMessageDeleted(messageId, "softDelete", options);
  }

  /**
   * Restore a channel message that was soft-deleted.
   */
  async undoDeleteChannelMessage(
    messageId: string,
    options: { teamId?: string; channelId?: string; replyId?: string } = {}
  ): Promise<void> {
    return this.setChannelMessageDeleted(messageId, "undoSoftDelete", options);
  }

  private async setChannelMessageDeleted(
    messageId: string,
    action: "softDelete" | "undoSoftDelete",
    options: { teamId?: string; channelId?: string; replyId?: string } = {}
  ): Promise<void> {
    const client = await this.teams.getGraphClient();
    const verb = action === "softDelete" ? "delete" : "restore";

    try {
      await client.api(`${this.channelMessagePath(messageId, options)}/${action}`).post({});
    } catch (error) {
      throw wrapGraphError(error, `${verb} channel message ${options.replyId ?? messageId}`);
    }
  }

  /**
   * The path to a channel message, or to one reply inside its thread.
   *
   * Unlike the chat delete, this needs no /users/{me} segment - the team and
   * channel already scope it. Shared by edit, delete and restore so a reply can
   * never be addressed correctly by one and wrongly by another.
   */
  private channelMessagePath(
    messageId: string,
    options: { teamId?: string; channelId?: string; replyId?: string }
  ): string {
    const teamId = this.teams.getTeamId(options.teamId);
    const channelId = this.teams.getChannelId(options.channelId);
    const base = `/teams/${teamId}/channels/${channelId}/messages/${messageId}`;
    return options.replyId ? `${base}/replies/${options.replyId}` : base;
  }

  /**
   * Replace the body of a chat message the signed-in user sent.
   *
   * Graph offers no partial update: `content` replaces the whole body, so a
   * mention present in the original and absent from the replacement is dropped.
   * Conversion, sanitisation and @[Name] resolution run through the same
   * buildOutboundMessage the send path uses, so a corrected message cannot
   * render differently from the one it replaces.
   *
   * Only the sender can edit their own message. That is left to Graph rather
   * than pre-checked, since a pre-check costs a read on every call to prevent
   * an error Graph already returns.
   */
  async updateChatMessage(
    chatId: string,
    messageId: string,
    content: string,
    options: { format?: "text" | "markdown" } = {}
  ): Promise<void> {
    const client = await this.teams.getGraphClient();

    try {
      const outbound = await buildOutboundMessage(client, content, options.format);

      await client
        .api(`/chats/${chatId}/messages/${messageId}`)
        .patch({ body: outbound.body, ...(outbound.mentions ? { mentions: outbound.mentions } : {}) });
    } catch (error) {
      throw wrapGraphError(error, `update message ${messageId} in chat ${chatId}`);
    }
  }

  /**
   * Soft-delete a chat message the signed-in user sent. Reversible - see
   * undoDeleteChatMessage.
   */
  async deleteChatMessage(chatId: string, messageId: string): Promise<void> {
    return this.setChatMessageDeleted(chatId, messageId, "softDelete");
  }

  /**
   * Restore a chat message that was soft-deleted.
   */
  async undoDeleteChatMessage(chatId: string, messageId: string): Promise<void> {
    return this.setChatMessageDeleted(chatId, messageId, "undoSoftDelete");
  }

  /**
   * Both delete actions share a path, and that path must go through /users/{id}.
   * `POST /chats/{chat}/messages/{id}/softDelete` answers 405 Method Not Allowed -
   * the users-segment form is the only one Graph exposes, which is why this needs
   * getMe() where the edit path does not.
   */
  private async setChatMessageDeleted(
    chatId: string,
    messageId: string,
    action: "softDelete" | "undoSoftDelete"
  ): Promise<void> {
    const client = await this.teams.getGraphClient();
    const me = await this.teams.getMe();
    const verb = action === "softDelete" ? "delete" : "restore";

    try {
      await client.api(`/users/${me.id}/chats/${chatId}/messages/${messageId}/${action}`).post({});
    } catch (error) {
      throw wrapGraphError(error, `${verb} message ${messageId} in chat ${chatId}`);
    }
  }
}

/** Clamp a caller-supplied page size into Graph's accepted range. */
export function clampTop(top?: number): number {
  if (!top || top < 1) {
    return DEFAULT_TOP;
  }
  return Math.min(Math.floor(top), MAX_TOP);
}

/** Graph wants an unquoted ISO-8601 literal in $filter. */
function toGraphDate(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Invalid date "${value}". Use an ISO-8601 timestamp, e.g. 2026-08-01T00:00:00Z`);
  }
  return parsed.toISOString();
}

/** Map a Graph chatMessage onto the reader-facing shape. */
function toMessageInfo(message: any): MessageInfo {
  const user = message.from?.user;
  const application = message.from?.application;

  const authorName =
    user?.displayName ??
    application?.displayName ??
    (message.messageType && message.messageType !== "message" ? "System" : "Unknown");

  return {
    id: message.id,
    createdDateTime: message.createdDateTime,
    lastModifiedDateTime: message.lastModifiedDateTime ?? undefined,
    authorName,
    authorId: user?.id ?? undefined,
    text: htmlToText(
      message.body?.content ?? "",
      message.body?.contentType,
      message.mentions,
      message.attachments,
    ),
    replyCount: message["replies@odata.count"] ?? undefined,
    importance: message.importance ?? undefined,
    messageType: message.messageType ?? undefined,
    webUrl: message.webUrl ?? undefined,
    isDeleted: message.deletedDateTime ? true : undefined,
    hasEventDetail: message.eventDetail ? true : undefined,
    reactions: toReactions(message.reactions),
  };
}

function toReactions(raw: any): MessageReaction[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  return raw.map((reaction: any) => ({
    emoji: reaction.reactionType ?? "?",
    name: reaction.displayName ?? undefined,
    userId: reaction.user?.user?.id ?? undefined,
    userName: reaction.user?.user?.displayName ?? undefined,
    createdDateTime: reaction.createdDateTime ?? undefined,
  }));
}

/** Author names toMessageInfo uses when Graph sent no name. */
const PLACEHOLDER_AUTHORS = new Set(["Unknown", "System"]);

/** Reactor name lookups per read, how many run at once, and how long each may take. */
const MAX_NAME_LOOKUPS = 50;
const NAME_LOOKUP_CONCURRENCY = 5;
const NAME_LOOKUP_TIMEOUT_MS = 10_000;
/** Overall budget for one read's lookups; batches stop starting once it is spent. */
const NAME_LOOKUP_BUDGET_MS = 15_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Fill in who reacted. Graph sends only the reacting user's id, so names come from
 * the authors already in this read first, which covers most chats for free, and a
 * directory lookup (User.ReadBasic.All) for the rest. A failed lookup leaves the
 * name unset rather than failing the read.
 */
async function resolveReactionNames(client: any, messages: MessageInfo[]): Promise<MessageInfo[]> {
  const reactions = messages.flatMap((message) => message.reactions ?? []);
  if (reactions.length === 0) {
    return messages;
  }

  const names = new Map<string, string>();
  for (const message of messages) {
    // "Unknown" and "System" are placeholders for an author Graph sent without a
    // name, so they must not stop a lookup that could find the real one.
    if (message.authorId && !PLACEHOLDER_AUTHORS.has(message.authorName)) {
      names.set(message.authorId, message.authorName);
    }
  }

  const unknown = [
    ...new Set(
      reactions
        .filter((reaction) => !reaction.userName && reaction.userId && !names.has(reaction.userId))
        .map((reaction) => reaction.userId as string)
    ),
  ];

  // A first channel delta can cover hundreds of reactors. Firing a lookup for each
  // at once invites Graph throttling, so lookups are capped per read and run a few
  // at a time, each with a timeout so one slow call cannot hold the read up. The
  // timeout abandons the wait but cannot cancel the Graph call, so the concurrency
  // cap is best-effort; the overall budget bounds how long a read can spend here.
  const toLookUp = unknown.slice(0, MAX_NAME_LOOKUPS);
  const failures: string[] = [];
  const started = Date.now();
  for (let i = 0; i < toLookUp.length; i += NAME_LOOKUP_CONCURRENCY) {
    if (Date.now() - started > NAME_LOOKUP_BUDGET_MS) {
      console.error(
        `Reactions: stopped name lookups after ${i} of ${toLookUp.length}; the ${NAME_LOOKUP_BUDGET_MS} ms budget was spent.`
      );
      break;
    }
    await Promise.all(
      toLookUp.slice(i, i + NAME_LOOKUP_CONCURRENCY).map(async (id) => {
        try {
          const user: any = await withTimeout(
            client.api(`/users/${id}`).select("displayName").get(),
            NAME_LOOKUP_TIMEOUT_MS
          );
          if (user?.displayName) {
            names.set(id, user.displayName);
          }
        } catch (error) {
          // Guests and deleted users can fail to resolve; the reaction still shows.
          failures.push(`${id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      })
    );
  }
  if (unknown.length > toLookUp.length) {
    console.error(
      `Reactions: looked up ${toLookUp.length} of ${unknown.length} reactor names; the rest show as unknown user.`
    );
  }
  if (failures.length > 0) {
    console.error(`Reactions: ${failures.length} reactor name lookup(s) failed. First: ${failures[0]}`);
  }

  for (const reaction of reactions) {
    if (!reaction.userName && reaction.userId) {
      reaction.userName = names.get(reaction.userId);
    }
  }
  return messages;
}

/**
 * Filter a fetched page by modification date.
 * Used for channel messages, where Graph supports no $filter.
 */
function applyDateRange(messages: MessageInfo[], options: MessageReadOptions): MessageInfo[] {
  if (!options.since && !options.until) {
    return messages;
  }

  const since = options.since ? new Date(toGraphDate(options.since)).getTime() : undefined;
  const until = options.until ? new Date(toGraphDate(options.until)).getTime() : undefined;

  return messages.filter((message) => {
    const stamp = new Date(message.lastModifiedDateTime ?? message.createdDateTime).getTime();
    if (since !== undefined && stamp < since) return false;
    if (until !== undefined && stamp >= until) return false;
    return true;
  });
}

/**
 * Everything Graph said about a failure, message and raw body together.
 * The Graph client puts the inner error only in `body`, and the inner error is
 * where the two most misleading 403s in this package identify themselves.
 */
function graphErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const body = (error as { body?: unknown })?.body;
  return typeof body === "string" ? `${message} ${body}` : message;
}

/**
 * Turn a Graph failure into an actionable message.
 * A 403 here almost always means the token predates a scope change, which is
 * invisible from the error text alone - but two 403s mean something else
 * entirely and are checked first, because the generic advice actively misleads
 * on both.
 */
export function wrapGraphError(error: unknown, action: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  const statusCode = (error as { statusCode?: number })?.statusCode;
  const detail = graphErrorText(error);

  // Graph refuses to act on a message older than a recent window, and reports it
  // as 403 InsufficientPrivileges with MessageIdNotInAllowedRange buried in the
  // inner error. It is an id-range rejection wearing a permissions error, and the
  // re-authenticate advice below sends the reader after a problem that is not there.
  if (statusCode === 403 && /MessageIdNotInAllowedRange/i.test(detail)) {
    return new Error(
      `Failed to ${action}: the message id is outside the range Graph will act on.\n\n` +
        `Despite the 403, this is NOT a permissions problem and re-authenticating will not help. ` +
        `Graph only edits or deletes reasonably recent messages. Check the id came from a recent ` +
        `get-chat-messages read; an older message cannot be changed through the API at all.`
    );
  }

  // Teams, not Graph, refusing the action. The scope and the path were both
  // accepted - the ACL check inside Teams said no. The usual cause is a tenant
  // messaging policy that stops users deleting their own sent messages, which
  // no scope change can fix. Observed on a message the signed-in user had sent
  // seconds earlier, in a chat they were the sole member of, 2026-08-19.
  if (statusCode === 403 && /AclCheckFailed/i.test(detail)) {
    return new Error(
      `Failed to ${action}: Teams refused this, with AclCheckFailed.\n\n` +
        `The permission and the request are both fine - Graph accepted them and the refusal came ` +
        `from Teams itself. The usual cause is a tenant messaging policy that stops users editing ` +
        `or deleting their own sent messages. Check whether the Teams client offers the same action ` +
        `on the same message: if it does not, no scope change or re-authentication will help and a ` +
        `Teams administrator has to change the messaging policy.`
    );
  }

  // The channel edit/delete path. Naming the scope and the fact that it needs an
  // administrator is the whole answer - the generic advice below would have the
  // reader re-authenticating forever against a scope nobody has consented.
  if (statusCode === 403 && /ChannelMessage\.ReadWrite/.test(detail)) {
    return new Error(
      `Failed to ${action}: this needs the delegated scope ChannelMessage.ReadWrite, which is ` +
        `admin-consent gated and is not consented on this app registration.\n\n` +
        `Re-authenticating will not help - an administrator has to grant it on the registration, ` +
        `after which the existing cached token picks it up on its next silent refresh. Note that ` +
        `ChannelMessage.Edit does NOT substitute: Graph rejects it on every published method. ` +
        `The chat equivalents are unaffected and run on Chat.ReadWrite.`
    );
  }

  if (statusCode === 403) {
    return new Error(
      `Failed to ${action}: ${message}\n\n` +
        `This is a permissions failure: the signed-in account, or the app registration, may not reach ` +
        `this resource. Do not log out to fix it - logging out deletes the refresh token, and a silent ` +
        `refresh already picks up any newly consented permission. Run 'auth-status', and check the user ` +
        `can open the same chat or channel in Teams.`
    );
  }

  return new Error(`Failed to ${action}: ${message}`);
}

const NON_ENTRA_KINDS: Record<string, string> = {
  "#microsoft.graph.microsoftAccountUserConversationMember": "personal account",
  "#microsoft.graph.anonymousGuestConversationMember": "anonymous guest",
  "#microsoft.graph.skypeForBusinessUserConversationMember": "Skype for Business user",
  "#microsoft.graph.skypeUserConversationMember": "Skype user",
};

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Map a Graph aadUserConversationMember, dropping null fields rather than keeping
 * them. external compares the home tenant with ours only when ours is a tenant id
 * (TEAMS_TENANT_ID may be a domain), and a guest is external whatever its tenant,
 * since a B2B guest can carry the host tenant's id.
 */
function toChatMember(m: any, ownTenant: string): ChatMemberInfo {
  const member: ChatMemberInfo = { name: m?.displayName ?? "" };
  if (m?.email) member.email = m.email;
  if (m?.tenantId) member.tenantId = m.tenantId;
  if (m?.userId) member.userId = m.userId;
  const roles = Array.isArray(m?.roles) ? m.roles.filter((r: any) => typeof r === "string" && r) : [];
  if (roles.length) member.roles = roles;
  const guest = roles.some((r: string) => r.toLowerCase() === "guest");
  const comparable = GUID.test(ownTenant ?? "") && typeof member.tenantId === "string";
  // Only an Entra user can belong to our organisation: a personal Microsoft account
  // or an anonymous meeting guest is external whatever else it carries.
  const type = typeof m?.["@odata.type"] === "string" ? m["@odata.type"] : "";
  if (type && type !== "#microsoft.graph.aadUserConversationMember") {
    member.kind = NON_ENTRA_KINDS[type] ?? "not an Entra user";
    member.external = true;
  } else if (guest) member.external = true;
  else if (comparable) member.external = member.tenantId!.toLowerCase() !== ownTenant.toLowerCase();
  return member;
}
