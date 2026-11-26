import axios from "axios";
import { state, addLog, cleanChannelName } from "./state";
import { postTwitchGql } from "./twitch";
import { parseIrcMessage, parseBadges, buildFragments } from "./chat";
import type { ChatBroadcastEvent } from "../types";

export const GO_LIVE_MARKER_USER_LOGIN = "__vod_automator_live_marker__";
export const GO_LIVE_MARKER_BODY = "— Stream went live —";

export interface PreStreamSnapshotResult {
  source: "robotty" | "twitch_gql" | "robotty+twitch_gql" | "none";
  /** Pre-stream (< 0) messages capped to maxMessages, followed by the Go-Live Divider when non-empty */
  seededPreStreamComments: any[];
  /** Count of actual pre-stream user/notice messages (excluding the Go-Live Divider) */
  preStreamMessageCount: number;
  /** Count of pre-stream messages pruned because they were older than lookbackMins (strict mode) or deleted by pre-stream moderation */
  prunedPreStreamCount: number;
  /** True when dynamic lookback reached past the preferred lookbackMins window to fill the render window */
  expandedBeyondLookback: boolean;
  /** Human-readable relative age label of the oldest seeded pre-stream message (e.g. "[-14h 22m]") */
  oldestPreStreamAgeLabel: string | null;
  /** Messages sent at >= streamCreatedAtMs during the 0-20s go-live polling detection gap */
  startupLiveComments: any[];
  /** Carry-over events at 0.0s (pre-stream roomstate, active predictions, pinned messages) + startup live moderation events */
  initialEvents: ChatBroadcastEvent[];
  /** Sender badges referenced by pre-stream pinned chat overlays */
  pinnedBadges: { _id: string; version: string }[];
}

/**
 * Formats a negative pre-stream delta (in seconds before go-live) into a compact,
 * human-readable relative age tag for Frame 0:00 chat lines (e.g. "[-42s]", "[-14m]",
 * "[-1h 15m]", "[-2d 3h]").
 */
export function formatPreStreamRelativeTimestamp(deltaSeconds: number): string {
  const safeDelta = Number.isFinite(deltaSeconds) ? deltaSeconds : -1;
  const absSec = Math.max(1, Math.round(Math.abs(safeDelta)));
  if (absSec < 60) {
    return `[-${absSec}s]`;
  }
  if (absSec < 3600) {
    const mins = Math.floor(absSec / 60);
    return `[-${mins}m]`;
  }
  if (absSec < 86400) {
    const hours = Math.floor(absSec / 3600);
    const mins = Math.floor((absSec % 3600) / 60);
    return mins > 0 ? `[-${hours}h ${mins}m]` : `[-${hours}h]`;
  }
  const days = Math.floor(absSec / 86400);
  const hours = Math.floor((absSec % 86400) / 3600);
  return hours > 0 ? `[-${days}d ${hours}h]` : `[-${days}d]`;
}

/**
 * Stamps a relative pre-stream age prefix (e.g. "[-14m] ") onto a seeded pre-stream comment's
 * rendered text (`message.body`, `message.fragments`, or `USERNOTICE` `system-msg`) while
 * keeping 1st-party emote fragments and 3rd-party emote token boundaries intact.
 * Never stamps the Go-Live Divider row.
 */
export function applyPreStreamTimestampToComment(
  comment: any,
  deltaSeconds: number
): string | null {
  if (!comment || isGoLiveMarkerComment(comment)) return null;
  const ageLabel = formatPreStreamRelativeTimestamp(deltaSeconds);
  const prefix = `${ageLabel} `;

  if (!comment.event_data || typeof comment.event_data !== "object") {
    comment.event_data = {};
  }
  comment.event_data.is_pre_stream = true;
  comment.event_data.pre_stream_offset_seconds = parseFloat(deltaSeconds.toFixed(3));
  comment.event_data.pre_stream_age_label = ageLabel;

  if (comment.event_type === "usernotice") {
    const sysMsg = String(
      comment.user_notice_params?.["system-msg"] ??
        comment.event_data.system_message ??
        ""
    );
    const userMsg = String(comment.event_data.user_message ?? "");

    if (sysMsg) {
      const stampedSys = sysMsg.startsWith(prefix) ? sysMsg : `${prefix}${sysMsg}`;
      if (comment.user_notice_params && typeof comment.user_notice_params === "object") {
        comment.user_notice_params["system-msg"] = stampedSys;
      }
      if (
        comment.message?.user_notice_params &&
        typeof comment.message.user_notice_params === "object"
      ) {
        comment.message.user_notice_params["system-msg"] = stampedSys;
      }
      comment.event_data.system_message = stampedSys;
      if (!userMsg && comment.message) {
        comment.message.body = stampedSys;
        comment.message.fragments = [{ text: stampedSys }];
      }
    } else if (comment.message) {
      const body = String(comment.message.body ?? "");
      if (!body.startsWith(prefix)) {
        comment.message.body = `${prefix}${body}`;
        const existingFrags = Array.isArray(comment.message.fragments)
          ? comment.message.fragments
          : [{ text: body }];
        comment.message.fragments = [{ text: prefix }, ...existingFrags];
      }
    }
    return ageLabel;
  }

  if (comment.message) {
    const body = String(comment.message.body ?? "");
    if (!body.startsWith(prefix)) {
      comment.message.body = `${prefix}${body}`;
      const existingFrags = Array.isArray(comment.message.fragments)
        ? comment.message.fragments
        : [{ text: body }];
      // Omit `emoticon: null` on plain-text fragments so `hasVodChatMessages` preserves native live-chat detection
      comment.message.fragments = [{ text: prefix }, ...existingFrags];
    }
  }
  return ageLabel;
}

export function isPreStreamComment(comment: any): boolean {
  if (!comment) return false;
  if (comment.event_data?.is_pre_stream === true) return true;
  if (typeof comment._id === "string" && comment._id.startsWith("go-live-marker-")) return true;
  if (comment.commenter?.name === GO_LIVE_MARKER_USER_LOGIN) return true;
  return false;
}

export function isFrameZeroSeededComment(comment: any): boolean {
  return isPreStreamComment(comment) || comment?.event_data?.is_frame_zero_seed === true;
}

export function isGoLiveMarkerComment(comment: any): boolean {
  if (!comment) return false;
  if (comment.event_data?.is_go_live_marker === true) return true;
  if (typeof comment._id === "string" && comment._id.startsWith("go-live-marker-")) return true;
  if (comment.commenter?.name === GO_LIVE_MARKER_USER_LOGIN) return true;
  return false;
}

/**
 * Builds a prominent, renderer-safe Go-Live boundary divider comment compatible with
 * both ChatRenderCLI (v2.0-extended) and legacy TwitchDownloaderCLI.
 */
export function createGoLiveMarkerComment(params: {
  streamId: string;
  twitchId: string;
  goLiveIso: string;
  offsetSec: number;
}): any {
  const { streamId, twitchId, goLiveIso, offsetSec } = params;
  const userNoticeParams: Record<string, string> = {
    "msg-id": "highlighted-message",
  };
  return {
    _id: `go-live-marker-${streamId || Date.now()}`,
    created_at: goLiveIso,
    updated_at: goLiveIso,
    channel_id: String(twitchId || "0"),
    content_type: "video",
    content_id: String(streamId || ""),
    content_offset_seconds: offsetSec,
    commenter: {
      display_name: "LIVE",
      _id: "0",
      name: GO_LIVE_MARKER_USER_LOGIN,
      type: "user",
      bio: "",
      created_at: goLiveIso,
      updated_at: goLiveIso,
      logo: "",
    },
    source: "chat",
    state: "published",
    bits_spent: 0,
    user_notice_params: userNoticeParams,
    first_msg: false,
    returning_chatter: false,
    message: {
      body: GO_LIVE_MARKER_BODY,
      fragments: [{ text: GO_LIVE_MARKER_BODY }],
      is_action: true,
      user_badges: [],
      user_color: "#FF5C5C",
      bits_spent: 0,
      user_notice_params: userNoticeParams,
    },
    event_type: "chat_message",
    event_data: {
      msg_id: "highlighted-message",
      msg_id_type: "highlighted-message",
      is_first_message: false,
      first_msg: false,
      is_returning_chatter: false,
      returning_chatter: false,
      is_highlighted: true,
      is_subscriber: false,
      is_mod: false,
      is_vip: false,
      bits_spent: 0,
      custom_reward_id: null,
      is_pre_stream: true,
      is_go_live_marker: true,
    },
  };
}

function buildCommentFromParsedIrc(
  parsed: ReturnType<typeof parseIrcMessage>,
  sentTsMs: number,
  contentOffsetSeconds: number,
  twitchId: string,
  streamId: string,
  gifterSenderCountCache: Map<string, number>,
  isPreStream: boolean,
  preStreamDeltaSec?: number
): any | null {
  if (!parsed) return null;

  if (parsed.command === "PRIVMSG") {
    let msgBody = parsed.message;
    let isAction = false;
    let emotesTag = parsed.tags.emotes || "";

    if (msgBody.startsWith("\x01ACTION ") && msgBody.endsWith("\x01")) {
      msgBody = msgBody.substring(8, msgBody.length - 1);
      isAction = true;

      if (emotesTag) {
        const shiftedEmotes: string[] = [];
        for (const group of emotesTag.split("/")) {
          const [id, positions] = group.split(":");
          if (!positions) continue;
          const shiftedPositions = positions
            .split(",")
            .map((pos) => {
              const [start, end] = pos.split("-");
              return `${Math.max(0, parseInt(start, 10) - 8)}-${Math.max(0, parseInt(end, 10) - 8)}`;
            })
            .join(",");
          shiftedEmotes.push(`${id}:${shiftedPositions}`);
        }
        emotesTag = shiftedEmotes.join("/");
      }
    }

    const isFirstMsg = parsed.tags["first-msg"] === "1";
    const isReturningChatter = parsed.tags["returning-chatter"] === "1";
    const isSubscriber = parsed.tags["subscriber"] === "1";
    const isMod = parsed.tags["mod"] === "1";
    const isVip = parsed.tags["vip"] === "1" || (parsed.tags.badges || "").includes("vip/");
    const msgIdType = parsed.tags["msg-id"] || "";
    const isHighlighted = msgIdType === "highlighted-message";
    const customRewardId = parsed.tags["custom-reward-id"] || "";
    const bitsSpent = parseInt(parsed.tags["bits"] || "0", 10) || 0;

    const userNoticeParams: Record<string, string> = {};
    for (const key of [
      "first-msg",
      "returning-chatter",
      "msg-id",
      "custom-reward-id",
      "animation-id",
      "msg-param-emote-id",
      "reply-parent-msg-id",
      "reply-parent-user-id",
      "reply-parent-user-login",
      "reply-parent-display-name",
      "reply-parent-msg-body",
      "reply-thread-parent-msg-id",
      "reply-thread-parent-user-login",
      "pinned-chat-paid-amount",
      "pinned-chat-paid-currency",
      "pinned-chat-paid-exponent",
      "pinned-chat-paid-level",
      "pinned-chat-paid-is-system-message",
      "source-room-id",
      "source-id",
      "source-badges",
    ]) {
      if (parsed.tags[key] !== undefined && parsed.tags[key] !== "") {
        userNoticeParams[key] = parsed.tags[key];
      }
    }

    const eventData: Record<string, any> = {
      msg_id: msgIdType || null,
      msg_id_type: msgIdType || null,
      is_first_message: isFirstMsg,
      first_msg: isFirstMsg,
      is_returning_chatter: isReturningChatter,
      returning_chatter: isReturningChatter,
      is_highlighted: isHighlighted,
      is_subscriber: isSubscriber,
      is_mod: isMod,
      is_vip: isVip,
      bits_spent: bitsSpent,
      custom_reward_id: customRewardId || null,
    };

    if (isPreStream) {
      eventData.is_pre_stream = true;
      if (preStreamDeltaSec !== undefined) {
        eventData.pre_stream_offset_seconds = preStreamDeltaSec;
      }
    }

    if (parsed.tags["reply-parent-msg-id"]) {
      eventData.reply = {
        parent_msg_id: parsed.tags["reply-parent-msg-id"],
        parent_user_id: parsed.tags["reply-parent-user-id"] || "",
        parent_user_login: parsed.tags["reply-parent-user-login"] || "",
        parent_display_name: parsed.tags["reply-parent-display-name"] || "",
        parent_msg_body: parsed.tags["reply-parent-msg-body"] || "",
        thread_parent_msg_id: parsed.tags["reply-thread-parent-msg-id"] || "",
        thread_user_login: parsed.tags["reply-thread-parent-user-login"] || "",
      };
    }

    if (
      msgIdType === "gigantified-emote-message" ||
      msgIdType === "animated-message" ||
      msgIdType === "message-effect" ||
      parsed.tags["animation-id"]
    ) {
      let powerUpEmoteId: string | null = parsed.tags["msg-param-emote-id"] || null;
      if (!powerUpEmoteId && emotesTag) {
        const groups = emotesTag.split("/").filter(Boolean);
        if (groups.length > 0) {
          powerUpEmoteId = groups[groups.length - 1].split(":")[0] || null;
        }
      }
      eventData.power_up = {
        type: msgIdType || "message-effect",
        emote_id: powerUpEmoteId,
        animation_id: parsed.tags["animation-id"] || null,
      };
    }

    if (parsed.tags["pinned-chat-paid-amount"]) {
      const rawAmt = parseInt(parsed.tags["pinned-chat-paid-amount"], 10) || 0;
      const exp = parseInt(parsed.tags["pinned-chat-paid-exponent"] || "2", 10);
      const decAmt = parseFloat((rawAmt / Math.pow(10, exp)).toFixed(Math.max(0, exp)));
      eventData.hype_chat = {
        amount: rawAmt,
        exponent: exp,
        DecimalAmount: decAmt,
        decimal_amount: decAmt,
        currency: parsed.tags["pinned-chat-paid-currency"] || "USD",
        level: parsed.tags["pinned-chat-paid-level"] || "ONE",
        is_system_message: parsed.tags["pinned-chat-paid-is-system-message"] === "1",
      };
    }

    if (parsed.tags["source-room-id"]) {
      eventData.shared_chat = {
        source_room_id: parsed.tags["source-room-id"],
        source_msg_id: parsed.tags["source-id"] || "",
        source_badges: parsed.tags["source-badges"] || "",
      };
    }

    const iso = new Date(sentTsMs).toISOString();
    return {
      _id: parsed.tags.id || `msg-${sentTsMs}-${Math.random().toString(36).slice(2, 8)}`,
      created_at: iso,
      updated_at: iso,
      channel_id: twitchId,
      content_type: "video",
      content_id: streamId,
      content_offset_seconds: contentOffsetSeconds,
      commenter: {
        display_name: parsed.tags["display-name"] || parsed.username,
        _id: parsed.tags["user-id"] || "",
        name: parsed.username,
        type: "user",
        bio: "",
        created_at: iso,
        updated_at: iso,
        logo: "",
      },
      source: "chat",
      state: "published",
      bits_spent: bitsSpent,
      user_notice_params: userNoticeParams,
      first_msg: isFirstMsg,
      returning_chatter: isReturningChatter,
      message: {
        body: msgBody,
        fragments: buildFragments(msgBody, emotesTag),
        is_action: isAction,
        user_badges: parseBadges(parsed.tags.badges || ""),
        user_color: parsed.tags.color || null,
        bits_spent: bitsSpent,
        user_notice_params: userNoticeParams,
      },
      event_type: customRewardId ? "channel_points_custom_reward_redemption" : "chat_message",
      event_data: eventData,
    };
  }

  if (parsed.command === "USERNOTICE") {
    const msgId = parsed.tags["msg-id"] || "usernotice";
    const systemMsg = parsed.tags["system-msg"] || "";
    const userMsg = parsed.message || "";
    const emotesTag = parsed.tags.emotes || "";
    const displayBody = userMsg || systemMsg;
    const fragments = userMsg ? buildFragments(userMsg, emotesTag) : [{ text: systemMsg }];

    const userNoticeParams: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed.tags)) {
      if (
        k === "msg-id" ||
        k === "system-msg" ||
        k.startsWith("msg-param-") ||
        k === "login" ||
        k === "display-name"
      ) {
        userNoticeParams[k] = v;
      }
    }

    const loginName = parsed.tags["login"] || parsed.username || "twitch";
    const displayName = parsed.tags["display-name"] || loginName || "Twitch";
    const userId = parsed.tags["user-id"] || "0";
    const originId = parsed.tags["msg-param-origin-id"] || "";

    const rawSenderCountStr =
      parsed.tags["msg-param-sender-count"] ?? parsed.tags["msg-param-cumulative-gift-count"];
    const parsedSenderCount =
      rawSenderCountStr !== undefined && rawSenderCountStr !== ""
        ? parseInt(rawSenderCountStr, 10)
        : NaN;

    let effectiveSenderCount: number | null =
      !isNaN(parsedSenderCount) && parsedSenderCount > 0 ? parsedSenderCount : null;

    if (effectiveSenderCount !== null) {
      if (originId) gifterSenderCountCache.set(`origin:${originId}`, effectiveSenderCount);
      if (userId && userId !== "0") gifterSenderCountCache.set(`uid:${userId}`, effectiveSenderCount);
      if (loginName && loginName !== "twitch") {
        gifterSenderCountCache.set(`login:${loginName.toLowerCase()}`, effectiveSenderCount);
      }
    } else if (
      msgId === "subgift" ||
      msgId === "submysterygift" ||
      msgId === "communitypayforward"
    ) {
      const cachedCount =
        (originId ? gifterSenderCountCache.get(`origin:${originId}`) : undefined) ??
        (userId && userId !== "0" ? gifterSenderCountCache.get(`uid:${userId}`) : undefined) ??
        (loginName ? gifterSenderCountCache.get(`login:${loginName.toLowerCase()}`) : undefined);
      if (cachedCount !== undefined && cachedCount > 0) {
        effectiveSenderCount = cachedCount;
      }
    }

    if (effectiveSenderCount !== null && effectiveSenderCount > 0) {
      userNoticeParams["msg-param-sender-count"] = String(effectiveSenderCount);
    } else if (
      userNoticeParams["msg-param-sender-count"] === "0" ||
      userNoticeParams["msg-param-sender-count"] === ""
    ) {
      delete userNoticeParams["msg-param-sender-count"];
    }

    const iso = new Date(sentTsMs).toISOString();
    const eventData: Record<string, any> = {
      notice_type: msgId,
      category: msgId,
      system_message: systemMsg,
      user_message: userMsg,
      announcement_color: parsed.tags["msg-param-color"] || null,
      cumulative_months: parsed.tags["msg-param-cumulative-months"]
        ? parseInt(parsed.tags["msg-param-cumulative-months"], 10)
        : null,
      streak_months: parsed.tags["msg-param-streak-months"]
        ? parseInt(parsed.tags["msg-param-streak-months"], 10)
        : null,
      sub_plan: parsed.tags["msg-param-sub-plan"] || null,
      sub_plan_name: parsed.tags["msg-param-sub-plan-name"] || null,
      recipient_id: parsed.tags["msg-param-recipient-id"] || null,
      recipient_user_id: parsed.tags["msg-param-recipient-id"] || null,
      recipient_user_name: parsed.tags["msg-param-recipient-user-name"] || null,
      recipient_user_login: parsed.tags["msg-param-recipient-user-name"] || null,
      recipient_display_name: parsed.tags["msg-param-recipient-display-name"] || null,
      mass_gift_count: parsed.tags["msg-param-mass-gift-count"]
        ? parseInt(parsed.tags["msg-param-mass-gift-count"], 10)
        : null,
      sender_total_gifts: effectiveSenderCount,
      raid_viewer_count: parsed.tags["msg-param-viewerCount"]
        ? parseInt(parsed.tags["msg-param-viewerCount"], 10)
        : null,
      raid_display_name: parsed.tags["msg-param-displayName"] || null,
      milestone_category: parsed.tags["msg-param-category"] || null,
      milestone_value: parsed.tags["msg-param-value"]
        ? parseInt(parsed.tags["msg-param-value"], 10)
        : null,
      milestone_reward: parsed.tags["msg-param-copoReward"]
        ? parseInt(parsed.tags["msg-param-copoReward"], 10)
        : null,
      params: userNoticeParams,
    };

    if (isPreStream) {
      eventData.is_pre_stream = true;
      if (preStreamDeltaSec !== undefined) {
        eventData.pre_stream_offset_seconds = preStreamDeltaSec;
      }
    }

    return {
      _id:
        parsed.tags.id ||
        `usernotice-${sentTsMs}-${Math.random().toString(36).slice(2, 8)}`,
      created_at: iso,
      updated_at: iso,
      channel_id: twitchId,
      content_type: "video",
      content_id: streamId,
      content_offset_seconds: contentOffsetSeconds,
      commenter: {
        display_name: displayName,
        _id: userId,
        name: loginName,
        type: "user",
        bio: "",
        created_at: iso,
        updated_at: iso,
        logo: "",
      },
      source: "chat",
      state: "published",
      bits_spent: 0,
      user_notice_params: userNoticeParams,
      message: {
        body: displayBody,
        fragments,
        is_action: false,
        user_badges: parseBadges(parsed.tags.badges || ""),
        user_color: parsed.tags.color || null,
        bits_spent: 0,
        user_notice_params: userNoticeParams,
      },
      event_type: "usernotice",
      event_data: eventData,
    };
  }

  return null;
}

async function fetchPreStreamOverlayStickies(
  channelLogin: string,
  streamCreatedAtMs: number
): Promise<{
  events: ChatBroadcastEvent[];
  pinnedBadges: { _id: string; version: string }[];
}> {
  const events: ChatBroadcastEvent[] = [];
  const pinnedBadges: { _id: string; version: string }[] = [];
  const goLiveIso = new Date(streamCreatedAtMs).toISOString();

  try {
    const res = await postTwitchGql({
      query: `query($login: String!) {
        user(login: $login) {
          channel {
            activePredictionEvents {
              id
              title
              status
              createdAt
              predictionWindowSeconds
              lockedAt
              endedAt
              winningOutcome { id }
              outcomes {
                id
                title
                color
                totalPoints
                totalUsers
                topPredictors {
                  points
                  user { id login displayName }
                }
              }
            }
            pinnedChatMessages(first: 5) {
              edges {
                node {
                  id
                  type
                  startsAt
                  endsAt
                  updatedAt
                  pinnedBy { id displayName }
                  pinnedMessage {
                    id
                    sentAt
                    content { text }
                    sender {
                      id
                      displayName
                      chatColor
                      displayBadges { setID version }
                    }
                  }
                }
              }
            }
          }
        }
      }`,
      variables: { login: cleanChannelName(channelLogin) },
    });

    const channelNode = res.data?.data?.user?.channel;
    if (!channelNode) {
      return { events, pinnedBadges };
    }

    const activePreds = Array.isArray(channelNode.activePredictionEvents)
      ? channelNode.activePredictionEvents
      : [];
    for (const pred of activePreds) {
      if (!pred || !pred.id) continue;
      const st = String(pred.status || "ACTIVE").toUpperCase();
      if (st === "RESOLVED" || st === "CANCELED" || st === "CANCELLED") continue;

      const outcomes = Array.isArray(pred.outcomes)
        ? pred.outcomes.map((o: any) => ({
            id: o.id,
            title: o.title || "",
            color: o.color || "BLUE",
            total_points: o.totalPoints || 0,
            total_users: o.totalUsers || 0,
            top_predictors: Array.isArray(o.topPredictors)
              ? o.topPredictors.slice(0, 5).map((tp: any) => ({
                  user_id: tp.user?.id || "",
                  user_display_name: tp.user?.displayName || tp.user?.login || "",
                  points: tp.points || 0,
                }))
              : [],
          }))
        : [];

      events.push({
        _id: `pred-prestream-${pred.id}`,
        created_at: pred.createdAt || goLiveIso,
        content_offset_seconds: 0,
        source: "pubsub",
        type: "prediction",
        event_type: "prediction",
        category: st === "LOCKED" ? "prediction_locked" : "prediction_created",
        carried_over: true,
        data: {
          pubsub_type: st === "LOCKED" ? "event-locked" : "event-created",
          prediction_id: String(pred.id),
          title: pred.title || "",
          status: st,
          prediction_window_seconds: pred.predictionWindowSeconds || 0,
          created_at: pred.createdAt || goLiveIso,
          locked_at: pred.lockedAt || null,
          ended_at: pred.endedAt || null,
          winning_outcome_id: pred.winningOutcome?.id || null,
          outcomes,
        },
      });
    }

    const pinEdges = Array.isArray(channelNode.pinnedChatMessages?.edges)
      ? channelNode.pinnedChatMessages.edges
      : [];
    for (const edge of pinEdges) {
      const node = edge?.node;
      const msg = node?.pinnedMessage;
      if (!node || !node.id || !msg) continue;

      if (node.endsAt) {
        const endsMs = new Date(node.endsAt).getTime();
        if (Number.isFinite(endsMs) && endsMs <= streamCreatedAtMs) {
          continue;
        }
      }

      const senderBadges = Array.isArray(msg.sender?.displayBadges)
        ? msg.sender.displayBadges
            .filter((b: any) => b && b.setID)
            .map((b: any) => ({
              _id: String(b.setID),
              version: String(b.version || "1"),
            }))
        : [];

      for (const b of senderBadges) {
        pinnedBadges.push(b);
      }

      const startsSec = node.startsAt
        ? Math.floor(new Date(node.startsAt).getTime() / 1000)
        : Math.floor(streamCreatedAtMs / 1000);
      const endsSec = node.endsAt
        ? Math.floor(new Date(node.endsAt).getTime() / 1000)
        : null;
      const updatedSec = node.updatedAt
        ? Math.floor(new Date(node.updatedAt).getTime() / 1000)
        : startsSec;
      const pinType = node.type || "MOD_PIN";
      const messageText = msg.content?.text || "";

      events.push({
        _id: `pin-prestream-${node.id}`,
        created_at: node.startsAt || goLiveIso,
        content_offset_seconds: 0,
        source: "pubsub",
        type: "pinned_chat",
        event_type: "pinned_chat",
        category: "pin_message",
        carried_over: true,
        data: {
          action: "pin-message",
          pin_id: String(node.id),
          type: pinType,
          pin_type: pinType,
          message_id: msg.id || "",
          message_text: messageText,
          sender_id: msg.sender?.id || "",
          sender_display_name: msg.sender?.displayName || "",
          sender_color: msg.sender?.chatColor || null,
          sender_badges: senderBadges,
          pinned_by_id: node.pinnedBy?.id || "",
          pinned_by_display_name: node.pinnedBy?.displayName || "",
          starts_at: startsSec,
          ends_at: endsSec,
          updated_at: updatedSec,
          ...(node.pinnedBy
            ? {
                pinned_by: {
                  id: node.pinnedBy.id,
                  display_name: node.pinnedBy.displayName,
                },
              }
            : {}),
          message: {
            id: msg.id || "",
            text: messageText,
            sender: {
              id: msg.sender?.id || "",
              display_name: msg.sender?.displayName || "",
              chat_color: msg.sender?.chatColor || null,
              badges: senderBadges,
            },
          },
        },
      });
    }
  } catch (_) {
    // Non-fatal: sticky overlay pre-fetch is best-effort
  }

  return { events, pinnedBadges };
}

interface ReplayedIrcHistory {
  rawPreStreamEntries: { sentTsMs: number; comment: any }[];
  prunedByModerationCount: number;
  startupLiveEntries: { sentTsMs: number; comment: any }[];
  startupLiveEvents: ChatBroadcastEvent[];
  preStreamRoomState: {
    emote_only?: boolean;
    subs_only?: boolean;
    slow_seconds?: number;
    followers_only_minutes?: number;
    r9k?: boolean;
  };
}

/**
 * Replays raw chronological IRCv3 lines (oldest -> newest), applying pre-stream moderation
 * (`rm-deleted`, `CLEARCHAT`, `CLEARMSG`) and splitting pre-stream vs. startup-gap live items.
 */
export function replayPreStreamIrcLines(
  ircLines: string[],
  params: {
    streamCreatedAtMs: number;
    twitchId: string;
    streamId: string;
    skipStartupLive?: boolean;
  }
): ReplayedIrcHistory {
  const { streamCreatedAtMs, twitchId, streamId, skipStartupLive = false } = params;
  let rawPreStreamEntries: { sentTsMs: number; comment: any }[] = [];
  let prunedByModerationCount = 0;
  const startupLiveEntries: { sentTsMs: number; comment: any }[] = [];
  const startupLiveEvents: ChatBroadcastEvent[] = [];
  const seenStartupClearMsgTargets = new Set<string>();
  const gifterCache = new Map<string, number>();
  const preStreamRoomState: ReplayedIrcHistory["preStreamRoomState"] = {};

  for (const rawLine of ircLines) {
    if (!rawLine || typeof rawLine !== "string") continue;
    const parsed = parseIrcMessage(rawLine.trim());
    if (!parsed) continue;

    const sentTsMs =
      parseInt(parsed.tags["tmi-sent-ts"] || parsed.tags["rm-received-ts"] || "0", 10) || 0;
    if (!sentTsMs) continue;

    const isPre = sentTsMs < streamCreatedAtMs;
    if (!isPre && skipStartupLive) continue;

    if (parsed.command === "PRIVMSG" || parsed.command === "USERNOTICE") {
      const rmDeleted = parsed.tags["rm-deleted"] === "1";
      if (isPre) {
        if (rmDeleted) {
          prunedByModerationCount++;
          continue;
        }
        const preDeltaSec = parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3));
        const comment = buildCommentFromParsedIrc(
          parsed,
          sentTsMs,
          0.0001,
          twitchId,
          streamId,
          gifterCache,
          true,
          preDeltaSec
        );
        if (comment) {
          rawPreStreamEntries.push({ sentTsMs, comment });
        }
      } else {
        const liveOffsetSec = Math.max(
          0.02,
          parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3))
        );
        const comment = buildCommentFromParsedIrc(
          parsed,
          sentTsMs,
          liveOffsetSec,
          twitchId,
          streamId,
          gifterCache,
          false
        );
        if (comment) {
          startupLiveEntries.push({ sentTsMs, comment });
          if (rmDeleted && comment._id && !seenStartupClearMsgTargets.has(comment._id)) {
            seenStartupClearMsgTargets.add(comment._id);
            startupLiveEvents.push({
              _id: `clearmsg-${sentTsMs}-${comment._id}`,
              created_at: new Date(sentTsMs).toISOString(),
              content_offset_seconds: parseFloat((liveOffsetSec + 0.05).toFixed(3)),
              source: "irc",
              type: "clearmsg",
              event_type: "clearmsg",
              category: "delete_message",
              data: {
                target_msg_id: comment._id,
                target_user_login: comment.commenter?.name || "",
                deleted_body: comment.message?.body || "",
                deleted_message_body: comment.message?.body || "",
                room_id: twitchId,
              },
            });
          }
        }
      }
      continue;
    }

    if (parsed.command === "CLEARCHAT") {
      const targetUserLogin = (parsed.message || "").trim();
      const targetUserId = parsed.tags["target-user-id"] || "";
      const banDurationRaw = parsed.tags["ban-duration"];
      const banDurationSeconds =
        banDurationRaw !== undefined && banDurationRaw !== ""
          ? parseInt(banDurationRaw, 10)
          : null;
      const action = !targetUserLogin
        ? "clear_all"
        : banDurationSeconds !== null
        ? "timeout"
        : "ban";

      if (isPre) {
        if (action === "clear_all") {
          prunedByModerationCount += rawPreStreamEntries.length;
          rawPreStreamEntries = [];
        } else {
          const targetLower = targetUserLogin.toLowerCase();
          const beforeLen = rawPreStreamEntries.length;
          rawPreStreamEntries = rawPreStreamEntries.filter((entry) => {
            const c = entry.comment;
            if (targetUserId && String(c.commenter?._id || "") === targetUserId) {
              return false;
            }
            if (targetLower && String(c.commenter?.name || "").toLowerCase() === targetLower) {
              return false;
            }
            return true;
          });
          prunedByModerationCount += beforeLen - rawPreStreamEntries.length;
        }
      } else {
        const liveOffsetSec = Math.max(
          0.02,
          parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3))
        );
        startupLiveEvents.push({
          _id: parsed.tags.id || `clearchat-${sentTsMs}-${targetUserLogin || "all"}`,
          created_at: new Date(sentTsMs).toISOString(),
          content_offset_seconds: liveOffsetSec,
          source: "irc",
          type: "clearchat",
          event_type: "clearchat",
          category: action === "clear_all" ? "clear_chat" : action,
          action,
          data: {
            action,
            target_user_id: targetUserId || null,
            target_user_login: targetUserLogin || null,
            ban_duration_seconds: banDurationSeconds,
            room_id: parsed.tags["room-id"] || twitchId,
          },
        });
      }
      continue;
    }

    if (parsed.command === "CLEARMSG") {
      const targetMsgId = parsed.tags["target-msg-id"] || "";
      const targetUserLogin = parsed.tags["login"] || "";
      const deletedBody = parsed.message || "";

      if (isPre) {
        if (targetMsgId) {
          const beforeLen = rawPreStreamEntries.length;
          rawPreStreamEntries = rawPreStreamEntries.filter(
            (entry) => entry.comment._id !== targetMsgId
          );
          prunedByModerationCount += beforeLen - rawPreStreamEntries.length;
        }
      } else if (targetMsgId && !seenStartupClearMsgTargets.has(targetMsgId)) {
        seenStartupClearMsgTargets.add(targetMsgId);
        const liveOffsetSec = Math.max(
          0.02,
          parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3))
        );
        startupLiveEvents.push({
          _id: `clearmsg-${sentTsMs}-${targetMsgId}`,
          created_at: new Date(sentTsMs).toISOString(),
          content_offset_seconds: liveOffsetSec,
          source: "irc",
          type: "clearmsg",
          event_type: "clearmsg",
          category: "delete_message",
          data: {
            target_msg_id: targetMsgId,
            target_user_login: targetUserLogin,
            deleted_body: deletedBody,
            deleted_message_body: deletedBody,
            room_id: parsed.tags["room-id"] || twitchId,
          },
        });
      }
      continue;
    }

    if (parsed.command === "ROOMSTATE") {
      if (isPre) {
        if (parsed.tags["emote-only"] !== undefined) {
          preStreamRoomState.emote_only = parsed.tags["emote-only"] === "1";
        }
        if (parsed.tags["subs-only"] !== undefined) {
          preStreamRoomState.subs_only = parsed.tags["subs-only"] === "1";
        }
        if (parsed.tags["slow"] !== undefined) {
          preStreamRoomState.slow_seconds = parseInt(parsed.tags["slow"], 10) || 0;
        }
        if (parsed.tags["followers-only"] !== undefined) {
          const val = parseInt(parsed.tags["followers-only"], 10);
          preStreamRoomState.followers_only_minutes = Number.isFinite(val) ? val : -1;
        }
        if (parsed.tags["r9k"] !== undefined) {
          preStreamRoomState.r9k = parsed.tags["r9k"] === "1";
        }
      } else {
        const liveOffsetSec = Math.max(
          0.02,
          parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3))
        );
        const stateChanges: Record<string, any> = {
          emote_only:
            parsed.tags["emote-only"] !== undefined
              ? parsed.tags["emote-only"] === "1"
              : null,
          subs_only:
            parsed.tags["subs-only"] !== undefined
              ? parsed.tags["subs-only"] === "1"
              : null,
          slow_seconds:
            parsed.tags["slow"] !== undefined
              ? parseInt(parsed.tags["slow"], 10) || 0
              : null,
          followers_only_minutes:
            parsed.tags["followers-only"] !== undefined
              ? Number.isFinite(parseInt(parsed.tags["followers-only"], 10))
                ? parseInt(parsed.tags["followers-only"], 10)
                : -1
              : null,
          r9k:
            parsed.tags["r9k"] !== undefined ? parsed.tags["r9k"] === "1" : null,
        };
        startupLiveEvents.push({
          _id: `roomstate-${sentTsMs}`,
          created_at: new Date(sentTsMs).toISOString(),
          content_offset_seconds: liveOffsetSec,
          source: "irc",
          type: "roomstate",
          event_type: "roomstate",
          category: "roomstate_updated",
          data: stateChanges,
        });
      }
      continue;
    }
  }

  return {
    rawPreStreamEntries,
    prunedByModerationCount,
    startupLiveEntries,
    startupLiveEvents,
    preStreamRoomState,
  };
}

/**
 * Selects, dynamically expands (when quiet waiting rooms under-fill the render window),
 * timestamps (`[-14m]`, `[-2h 15m]`, etc.), and orders Frame 0:00 pre-stream comments.
 */
export function selectAndStampPreStreamComments(params: {
  rawPreStreamEntries: { sentTsMs: number; comment: any }[];
  streamCreatedAtMs: number;
  streamId: string;
  twitchId: string;
  maxMessages: number;
  lookbackMins: number;
  dynamicLookback: boolean;
}): {
  seededPreStreamComments: any[];
  preStreamMessageCount: number;
  prunedByAgeCount: number;
  expandedBeyondLookback: boolean;
  oldestPreStreamAgeLabel: string | null;
  seenPreIds: Set<string>;
} {
  const {
    rawPreStreamEntries,
    streamCreatedAtMs,
    streamId,
    twitchId,
    maxMessages,
    lookbackMins,
    dynamicLookback,
  } = params;
  const minPreStreamTsMs = streamCreatedAtMs - lookbackMins * 60_000;

  // Deduplicate and sort all valid non-deleted pre-stream entries chronologically
  const seenPreIds = new Set<string>();
  const uniqueEntries: { sentTsMs: number; comment: any }[] = [];
  for (const entry of rawPreStreamEntries) {
    const id = entry.comment?._id;
    if (!id || seenPreIds.has(id)) continue;
    seenPreIds.add(id);
    uniqueEntries.push(entry);
  }
  uniqueEntries.sort((a, b) => a.sentTsMs - b.sentTsMs);

  const withinPreferred = uniqueEntries.filter((e) => e.sentTsMs >= minPreStreamTsMs);
  let chosenPool: { sentTsMs: number; comment: any }[];
  let prunedByAgeCount = 0;
  let expandedBeyondLookback = false;

  if (!dynamicLookback) {
    chosenPool = withinPreferred;
    prunedByAgeCount = uniqueEntries.length - withinPreferred.length;
  } else if (withinPreferred.length >= maxMessages) {
    chosenPool = withinPreferred;
  } else {
    // Dynamic window fill: pull older pre-stream history as far back as available to fill `maxMessages`
    chosenPool = uniqueEntries;
    expandedBeyondLookback = uniqueEntries.length > withinPreferred.length;
  }

  const cappedEntries =
    chosenPool.length > maxMessages
      ? chosenPool.slice(chosenPool.length - maxMessages)
      : chosenPool;

  let oldestPreStreamAgeLabel: string | null = null;
  const seededPreStreamComments: any[] = [];
  for (let i = 0; i < cappedEntries.length; i++) {
    const entry = cappedEntries[i];
    const c = entry.comment;
    const preDeltaSec = (entry.sentTsMs - streamCreatedAtMs) / 1000;
    const ageLabel = applyPreStreamTimestampToComment(c, preDeltaSec);
    if (i === 0 && ageLabel) {
      oldestPreStreamAgeLabel = ageLabel;
    }
    // Sub-frame fractional offsets (0.0001s .. 0.0150s) render on Frame 0 (0..16.67ms @ 60fps)
    // while maintaining deterministic chronological order and non-integer live precision.
    c.content_offset_seconds = parseFloat(((i + 1) * 0.0001).toFixed(4));
    seededPreStreamComments.push(c);
  }

  if (seededPreStreamComments.length > 0) {
    const markerOffsetSec = parseFloat(
      ((seededPreStreamComments.length + 1) * 0.0001).toFixed(4)
    );
    seededPreStreamComments.push(
      createGoLiveMarkerComment({
        streamId,
        twitchId,
        goLiveIso: new Date(streamCreatedAtMs).toISOString(),
        offsetSec: markerOffsetSec,
      })
    );
  }

  return {
    seededPreStreamComments,
    preStreamMessageCount: cappedEntries.length,
    prunedByAgeCount,
    expandedBeyondLookback,
    oldestPreStreamAgeLabel,
    seenPreIds,
  };
}

function extractOldestIrcTimestampMs(ircLines: string[]): number {
  let oldest = Number.POSITIVE_INFINITY;
  for (const line of ircLines) {
    if (!line || typeof line !== "string") continue;
    const m = line.match(/(?:tmi-sent-ts|rm-received-ts)=(\d+)/);
    if (m) {
      const ts = parseInt(m[1], 10);
      if (Number.isFinite(ts) && ts > 0 && ts < oldest) {
        oldest = ts;
      }
    }
  }
  return Number.isFinite(oldest) ? oldest : 0;
}

/**
 * Performs a one-shot pre-stream snapshot at the moment a broadcast goes live (no 24/7 offline sockets).
 * - Fetches recent IRCv3 history from `recent-messages.robotty.de` (up to 3 paginated 800-message pages,
 *   supplemented by Twitch GQL `recentChatMessages` when authenticated and under-filled).
 * - Applies pre-stream moderation (`CLEARCHAT` / `CLEARMSG`), dynamic window-filling lookback, and
 *   screen-height message capping.
 * - Stamps a relative pre-stream timestamp (e.g. `[-14m]`, `[-2h 15m]`) onto each seeded pre-stream message.
 * - Appends an explicit `LIVE — Stream went live —` highlighted divider row after pre-stream messages on Frame 0:00.
 * - Recovers any `0–20s` startup messages/moderation from the go-live polling gap at their exact live offsets.
 * - Queries active pre-stream Predictions and Pinned Chat overlays as `carried_over: true` events at `0.0s`.
 */
export async function fetchPreStreamSnapshot(params: {
  channelLogin: string;
  twitchId: string;
  streamId: string;
  streamCreatedAtMs: number;
  maxMessages?: number;
  lookbackMins?: number;
  dynamicLookback?: boolean;
  skipStartupLive?: boolean;
}): Promise<PreStreamSnapshotResult> {
  const cleanLogin = cleanChannelName(params.channelLogin);
  const twitchId = String(params.twitchId || "0");
  const streamId = String(params.streamId || "");
  const streamCreatedAtMs = params.streamCreatedAtMs || Date.now();
  const maxMessages = Math.max(
    5,
    Math.min(150, params.maxMessages ?? state.config.preStreamChatMaxMessages ?? 45)
  );
  const lookbackMins = Math.max(
    5,
    Math.min(10080, params.lookbackMins ?? state.config.preStreamChatLookbackMins ?? 60)
  );
  const dynamicLookback =
    params.dynamicLookback ?? state.config.preStreamChatDynamicLookback ?? true;
  const skipStartupLive =
    params.skipStartupLive ?? Date.now() - streamCreatedAtMs > 120_000;
  const minPreStreamTsMs = streamCreatedAtMs - lookbackMins * 60_000;

  const emptyResult: PreStreamSnapshotResult = {
    source: "none",
    seededPreStreamComments: [],
    preStreamMessageCount: 0,
    prunedPreStreamCount: 0,
    expandedBeyondLookback: false,
    oldestPreStreamAgeLabel: null,
    startupLiveComments: [],
    initialEvents: [],
    pinnedBadges: [],
  };

  if (!cleanLogin) return emptyResult;

  const overlayPromise = fetchPreStreamOverlayStickies(cleanLogin, streamCreatedAtMs);

  let usedRobotty = false;
  let usedTwitchGql = false;
  const robottyPagesOldestFirst: string[][] = [];
  let replayed: ReplayedIrcHistory = {
    rawPreStreamEntries: [],
    prunedByModerationCount: 0,
    startupLiveEntries: [],
    startupLiveEvents: [],
    preStreamRoomState: {},
  };

  // 1. Primary Source: Robotty Recent-Messages v2 API (raw IRCv3 lines with tags + moderation)
  // Supports up to 800 messages per page and `before=<epochMs>` backward pagination to fill quiet or fast-moving channels.
  const ROBOTTY_PAGE_LIMIT = 800;
  const MAX_ROBOTTY_PAGES = 3;
  let beforeCursorMs: number | undefined = skipStartupLive ? streamCreatedAtMs : undefined;

  try {
    for (let page = 0; page < MAX_ROBOTTY_PAGES; page++) {
      const beforeQuery =
        beforeCursorMs !== undefined ? `&before=${Math.floor(beforeCursorMs)}` : "";
      const robottyUrl = `https://recent-messages.robotty.de/api/v2/recent-messages/${encodeURIComponent(
        cleanLogin
      )}?limit=${ROBOTTY_PAGE_LIMIT}${beforeQuery}`;
      const res = await axios.get(robottyUrl, {
        timeout: 5000,
        headers: {
          "User-Agent": "VOD-Automator/6.2.7",
          Accept: "application/json",
        },
      });

      const ircLines: string[] = Array.isArray(res.data?.messages) ? res.data.messages : [];
      if (ircLines.length === 0) break;

      usedRobotty = true;
      robottyPagesOldestFirst.unshift(ircLines);

      // Replay all pages oldest -> newest so later CLEARCHAT/CLEARMSG prune earlier pages cleanly
      const seenRawLines = new Set<string>();
      const mergedLines: string[] = [];
      for (const pageLines of robottyPagesOldestFirst) {
        for (const line of pageLines) {
          if (typeof line !== "string" || !line || seenRawLines.has(line)) continue;
          seenRawLines.add(line);
          mergedLines.push(line);
        }
      }

      replayed = replayPreStreamIrcLines(mergedLines, {
        streamCreatedAtMs,
        twitchId,
        streamId,
        skipStartupLive,
      });

      const validUniqueIds = new Set<string>();
      let withinPreferredCount = 0;
      for (const entry of replayed.rawPreStreamEntries) {
        const id = entry.comment?._id;
        if (!id || validUniqueIds.has(id)) continue;
        validUniqueIds.add(id);
        if (entry.sentTsMs >= minPreStreamTsMs) {
          withinPreferredCount++;
        }
      }

      const oldestPageTsMs = extractOldestIrcTimestampMs(ircLines);

      // Stop paginating once we've filled the target window, exhausted Robotty's buffer, or passed the strict cutoff
      if (dynamicLookback && validUniqueIds.size >= maxMessages) break;
      if (
        !dynamicLookback &&
        (withinPreferredCount >= maxMessages ||
          (oldestPageTsMs > 0 && oldestPageTsMs < minPreStreamTsMs))
      ) {
        break;
      }
      if (ircLines.length < ROBOTTY_PAGE_LIMIT) break;
      if (!oldestPageTsMs) break;

      const nextCursorMs = Math.min(oldestPageTsMs - 1, streamCreatedAtMs);
      if (beforeCursorMs !== undefined && nextCursorMs >= beforeCursorMs) break;
      beforeCursorMs = nextCursorMs;
    }
  } catch (err: any) {
    addLog(
      `[Pre-Stream Chat] Robotty recent-messages lookup notice for @${cleanLogin}: ${err.message}`
    );
  }

  const rawPreStreamEntries = [...replayed.rawPreStreamEntries];
  const startupLiveEntries = [...replayed.startupLiveEntries];
  const startupLiveEvents = [...replayed.startupLiveEvents];
  const preStreamRoomState = replayed.preStreamRoomState;
  let prunedPreStreamCount = replayed.prunedByModerationCount;

  // Count how many unique pre-stream messages Robotty provided so far
  const robottyPreCount = new Set(
    rawPreStreamEntries.map((e) => e.comment?._id).filter(Boolean)
  ).size;

  // 2. Automatic Fallback & Supplemental Fill: Twitch GraphQL `channel(name).recentChatMessages` when OAuth token is configured
  if (
    robottyPreCount < maxMessages &&
    state.config.browserOAuthToken &&
    state.config.browserOAuthToken.trim().length > 0
  ) {
    try {
      const gqlRes = await postTwitchGql({
        query: `query($login: String!) {
          channel(name: $login) {
            recentChatMessages {
              id
              sentAt
              content {
                text
                fragments {
                  text
                  content {
                    __typename
                    ... on Emote {
                      id
                      token
                    }
                  }
                }
              }
              sender {
                id
                login
                displayName
                chatColor
                displayBadges {
                  setID
                  version
                }
              }
            }
          }
        }`,
        variables: { login: cleanLogin },
      });

      const recentMsgs = gqlRes.data?.data?.channel?.recentChatMessages;
      if (Array.isArray(recentMsgs) && recentMsgs.length > 0) {
        usedTwitchGql = true;
        for (const m of recentMsgs) {
          if (!m || !m.id || !m.sentAt || !m.sender) continue;
          const sentTsMs = new Date(m.sentAt).getTime();
          if (!Number.isFinite(sentTsMs) || sentTsMs <= 0) continue;

          const isPre = sentTsMs < streamCreatedAtMs;
          if (!isPre && skipStartupLive) continue;

          const rawFrags = Array.isArray(m.content?.fragments) ? m.content.fragments : [];
          // Omit `emoticon: null` on plain-text fragments so `hasVodChatMessages` treats these as native live chat
          const builtFragments =
            rawFrags.length > 0
              ? rawFrags.map((f: any) =>
                  f?.content?.__typename === "Emote" && f.content.id
                    ? {
                        text: f.text || f.content.token || "",
                        emoticon: {
                          emoticon_id: String(f.content.id),
                          emoticon_set_id: "",
                        },
                      }
                    : { text: f?.text || "" }
                )
              : [{ text: m.content?.text || "" }];

          const userBadges = Array.isArray(m.sender.displayBadges)
            ? m.sender.displayBadges
                .filter((b: any) => b && b.setID)
                .map((b: any) => ({
                  _id: String(b.setID),
                  version: String(b.version || "1"),
                }))
            : [];

          const iso = new Date(sentTsMs).toISOString();
          const offsetSec = isPre
            ? 0.0001
            : Math.max(0.02, parseFloat(((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3)));

          const tdComment: any = {
            _id: String(m.id),
            created_at: iso,
            updated_at: iso,
            channel_id: twitchId,
            content_type: "video",
            content_id: streamId,
            content_offset_seconds: offsetSec,
            commenter: {
              display_name: m.sender.displayName || m.sender.login || "Chatter",
              _id: String(m.sender.id || ""),
              name: m.sender.login || "chatter",
              type: "user",
              bio: "",
              created_at: iso,
              updated_at: iso,
              logo: "",
            },
            source: "chat",
            state: "published",
            bits_spent: 0,
            user_notice_params: {},
            first_msg: false,
            returning_chatter: false,
            message: {
              body: m.content?.text || builtFragments.map((f: any) => f.text).join(""),
              fragments: builtFragments,
              is_action: false,
              user_badges: userBadges,
              user_color: m.sender.chatColor || null,
              bits_spent: 0,
              user_notice_params: {},
            },
            event_type: "chat_message",
            event_data: isPre
              ? {
                  is_pre_stream: true,
                  pre_stream_offset_seconds: parseFloat(
                    ((sentTsMs - streamCreatedAtMs) / 1000).toFixed(3)
                  ),
                }
              : {},
          };

          if (isPre) {
            rawPreStreamEntries.push({ sentTsMs, comment: tdComment });
          } else {
            startupLiveEntries.push({ sentTsMs, comment: tdComment });
          }
        }
      }
    } catch (_) {
      // Non-fatal GQL fallback
    }
  }

  const source: PreStreamSnapshotResult["source"] =
    usedRobotty && usedTwitchGql
      ? "robotty+twitch_gql"
      : usedRobotty
      ? "robotty"
      : usedTwitchGql
      ? "twitch_gql"
      : "none";

  // 3. Apply dynamic/strict lookback selection, deduplicate, sort chronologically, stamp relative age tags, and cap to maxMessages
  const selected = selectAndStampPreStreamComments({
    rawPreStreamEntries,
    streamCreatedAtMs,
    streamId,
    twitchId,
    maxMessages,
    lookbackMins,
    dynamicLookback,
  });
  prunedPreStreamCount += selected.prunedByAgeCount;

  // Sort and deduplicate startup live comments (>= streamCreatedAtMs)
  startupLiveEntries.sort((a, b) => a.sentTsMs - b.sentTsMs);
  const seenLiveIds = new Set<string>(selected.seenPreIds);
  const startupLiveComments: any[] = [];
  for (const entry of startupLiveEntries) {
    const id = entry.comment?._id;
    if (!id || seenLiveIds.has(id)) continue;
    seenLiveIds.add(id);
    startupLiveComments.push(entry.comment);
  }

  // 4. Assemble initial carry-over events (pre-stream roomstate + sticky Predictions / Pinned Chat) + startup moderation
  const initialEvents: ChatBroadcastEvent[] = [];
  const hasActiveRoomRestriction =
    preStreamRoomState.emote_only === true ||
    preStreamRoomState.subs_only === true ||
    (typeof preStreamRoomState.slow_seconds === "number" &&
      preStreamRoomState.slow_seconds > 0) ||
    (typeof preStreamRoomState.followers_only_minutes === "number" &&
      preStreamRoomState.followers_only_minutes >= 0) ||
    preStreamRoomState.r9k === true;

  if (hasActiveRoomRestriction) {
    initialEvents.push({
      _id: `roomstate-prestream-${streamId || Date.now()}`,
      created_at: new Date(streamCreatedAtMs).toISOString(),
      content_offset_seconds: 0,
      source: "irc",
      type: "roomstate",
      event_type: "roomstate",
      category: "roomstate_updated",
      carried_over: true,
      data: {
        emote_only: preStreamRoomState.emote_only ?? null,
        subs_only: preStreamRoomState.subs_only ?? null,
        slow_seconds: preStreamRoomState.slow_seconds ?? null,
        slow_mode_seconds: preStreamRoomState.slow_seconds ?? null,
        followers_only_minutes: preStreamRoomState.followers_only_minutes ?? null,
        r9k: preStreamRoomState.r9k ?? null,
        r9k_unique_chat: preStreamRoomState.r9k ?? null,
      },
    });
  }

  const overlayStickies = await overlayPromise;
  initialEvents.push(...overlayStickies.events, ...startupLiveEvents);
  initialEvents.sort(
    (a, b) => (a.content_offset_seconds || 0) - (b.content_offset_seconds || 0)
  );

  return {
    source,
    seededPreStreamComments: selected.seededPreStreamComments,
    preStreamMessageCount: selected.preStreamMessageCount,
    prunedPreStreamCount,
    expandedBeyondLookback: selected.expandedBeyondLookback,
    oldestPreStreamAgeLabel: selected.oldestPreStreamAgeLabel,
    startupLiveComments,
    initialEvents,
    pinnedBadges: overlayStickies.pinnedBadges,
  };
}
