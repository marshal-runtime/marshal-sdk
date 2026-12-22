import { SlackError, type SlackApi } from "./api.js";
import type { SlackSender } from "./sender.js";
import type { HostSlackStore } from "./store.js";

export interface ChannelBootstrapOptions {
  api: SlackApi;
  store: HostSlackStore;
  sender: SlackSender;
  botUserId: string;
  bot: string;
  displayName: string;
  ownerEmail: string;
  visibility: "private" | "public";
  log: (line: string) => void;
  gap: (text: string) => Promise<unknown>;
  now?: () => Date;
}

type ConversationInfo = { channel?: { id?: string; creator?: string; is_private?: boolean; is_member?: boolean; name?: string } };

/**
 * The bot's own channel, `#bot-<id>` (v3 §3.5). Returns the channel id, or undefined (with a desk gap) when the channel
 * can't be used; the front then runs without channel posts.
 */
export async function bootstrapChannel(options: ChannelBootstrapOptions): Promise<string | undefined> {
  const { api, store, sender, botUserId, bot, log } = options;
  const isPrivate = options.visibility === "private";
  const name = `bot-${bot}`;
  const stored = store.channel();
  if (stored) {
    try {
      const info = await api.call<ConversationInfo>("conversations.info", { channel: stored.id });
      if (info.channel?.is_member === false) {
        await options.gap(`#${stored.name} exists but ${options.displayName} is no longer a member (a token rotation removes it). Invite the bot back and restart the host.`);
        return undefined;
      }
    } catch (error) {
      await options.gap(`The stored channel ${stored.id} of ${options.displayName} can't be read (${error instanceof SlackError ? error.code : "error"}); no channel posts until it is fixed.`);
      return undefined;
    }
    sender.adoptChannel(stored.id);
    return stored.id;
  }

  let channelId: string | undefined;
  try {
    const created = await api.call<{ channel?: { id?: string } }>("conversations.create", { name, is_private: isPrivate });
    channelId = created.channel?.id;
  } catch (error) {
    if (!(error instanceof SlackError) || error.code !== "name_taken") {
      await options.gap(`Could not create #${name}: ${error instanceof SlackError ? error.code : String(error)}.`);
      return undefined;
    }
    channelId = await adopt(options, name, isPrivate);
    if (!channelId) return undefined;
  }
  if (!channelId) {
    await options.gap(`Slack created #${name} without an id.`);
    return undefined;
  }

  store.setChannel({ id: channelId, name, isPrivate, createdBy: "host", createdAt: (options.now?.() ?? new Date()).toISOString() });
  sender.adoptChannel(channelId);

  // A failed invite or topic is not fatal (N9.2): the channel exists and the bot can post.
  try {
    const owner = await api.call<{ user?: { id?: string } }>("users.lookupByEmail", { email: options.ownerEmail });
    if (owner.user?.id) await api.call("conversations.invite", { channel: channelId, users: owner.user.id });
  } catch (error) {
    if (!(error instanceof SlackError && error.code === "already_in_channel")) {
      log(`slack channel: could not invite the owner (${error instanceof SlackError ? error.code : String(error)})`);
      await options.gap(`${options.displayName} created #${name} but could not invite ${options.ownerEmail}: invite them by hand.`);
    }
  }
  try {
    await api.call("conversations.setTopic", { channel: channelId, topic: `${options.displayName}: owner ${options.ownerEmail}. Reports, incidents and questions.` });
  } catch (error) {
    log(`slack channel: could not set the topic (${error instanceof SlackError ? error.code : String(error)})`);
  }
  log(`slack channel: #${name} ready (${isPrivate ? "private" : "public"})`);
  void botUserId;
  return channelId;
}

/** `name_taken`: adopt only a channel the bot itself created, of the configured privacy (r4 m7). */
async function adopt(options: ChannelBootstrapOptions, name: string, isPrivate: boolean): Promise<string | undefined> {
  const types = isPrivate ? "private_channel" : "public_channel";
  let cursor: string | undefined;
  for (let page = 0; page < 20; page += 1) {
    const listed = await options.api.call<{ channels?: { id: string; name: string }[]; response_metadata?: { next_cursor?: string } }>("conversations.list", {
      types,
      limit: 200,
      exclude_archived: true,
      ...(cursor ? { cursor } : {}),
    });
    const match = listed.channels?.find((channel) => channel.name === name);
    if (match) {
      const info = await options.api.call<ConversationInfo>("conversations.info", { channel: match.id });
      if (info.channel?.creator === options.botUserId && info.channel.is_private === isPrivate) return match.id;
      await options.gap(`#${name} already exists and ${options.displayName} did not create it; it was not adopted. Rename or archive it, then restart the host.`);
      return undefined;
    }
    cursor = listed.response_metadata?.next_cursor || undefined;
    if (!cursor) break;
  }
  await options.gap(`#${name} is taken and ${options.displayName} is not a member of a matching ${options.visibility} channel; it was not adopted.`);
  return undefined;
}
