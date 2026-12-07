import fs from "fs";
import path from "path";
import { spawn, type ChildProcess } from "child_process";
import WebSocket from "ws";
import { state, addLog, getLogVerbosity, updateTask, updatePipelineStage, removeTask, resolveTdPath, getChatRenderDimensionsForGame, getChatRenderDimensionsForChatFile, cleanChannelName, formatLocalDateYYYYMMDD } from "./state";
import { emitSessionsDelta, emitTasksDelta } from "./eventBus";
import { forceKillProcessTree, probeCliIpcControlSupport } from "./processControl";
import { refreshPowerGuard } from "./powerGuard";
import { attachHermesOverlayClient, refreshLiveChatAuth } from "./hermesClient";
import { postTwitchGql, fetchRecentVods } from "./twitch";
import {
  extractUsedEmotesAndBadgesFromComments,
  fetchFirstPartyEmotesFromMap,
  fetchTwitchBadgesFromMap,
  populateEmbeddedDataForChat,
  filterEmbeddedEntriesWithBytes,
  filterEmbeddedBadgesWithBytes,
  sanitizeEmbeddedData,
} from "./emotes";
import { ensureFfmpeg, getVideoDurationSeconds, checkVideoIsHevc } from "./ffmpeg";
import { isSessionHevcOrFmp4FromManifest, estimateFolderRenderDriftFromSegments } from "./sessionManifest";
import {
  getEventsSidecarPath,
  getCommentsJournalPath,
  getChatSessionHeaderPath,
  hasChatSource,
  enqueueBroadcastEventWrite,
  flushBroadcastEventWrites,
  readBroadcastEventsForChatFile,
  sliceAndCarryOverBroadcastEvents,
  applySyncOffsetToEvents,
  applySyncOffsetToComments,
  findLastCompleteCommentEnd,
  extractChatCommentsFallback,
  safeParseChatData,
  writeChatSessionHeader,
  readCommentsFromJournal,
  normalizeTwitchDownloaderSchema,
  writeJsonAtomic,
  sealMasterChatFileFromJournal,
  getEffectiveRenderSyncOffsetSec
} from "./chatCompiler";
import { fetchPreStreamSnapshot, isFrameZeroSeededComment } from "./preStreamChat";
import {
  registerChatRenderCoordinator,
  isCompositorBlockingChatRender,
  notifyHeavyJobIdle,
  dispatchAutoCompositeForRenderedSegment,
  isProcessingQueuePaused,
  setProcessingQueuePaused,
} from "./heavyJobCoordinator";

import { buildChatRenderCliArgs, resolveRenderOutputFormat } from "./chatRenderArgs";
import type { ChatBroadcastEvent, ChatRenderConfig } from "../types";

export {
  getEventsSidecarPath,
  getCommentsJournalPath,
  getChatSessionHeaderPath,
  hasChatSource,
  flushBroadcastEventWrites,
  readBroadcastEventsForChatFile,
  sliceAndCarryOverBroadcastEvents,
  applySyncOffsetToEvents,
  applySyncOffsetToComments,
  findLastCompleteCommentEnd,
  extractChatCommentsFallback,
  safeParseChatData,
  refreshLiveChatAuth
};

export function unescapeIrcTagValue(val: string): string {
  if (!val || !val.includes('\\')) return val || "";
  let out = "";
  for (let i = 0; i < val.length; i++) {
    if (val[i] === '\\' && i + 1 < val.length) {
      const next = val[i + 1];
      if (next === ':') { out += ';'; i++; }
      else if (next === 's') { out += ' '; i++; }
      else if (next === '\\') { out += '\\'; i++; }
      else if (next === 'r') { out += '\r'; i++; }
      else if (next === 'n') { out += '\n'; i++; }
      else { out += next; i++; }
    } else if (val[i] !== '\\') {
      out += val[i];
    }
  }
  return out;
}

export function parseIrcMessage(raw: string) {
  if (!raw.startsWith('@')) return null;

  const space1 = raw.indexOf(' ');
  if (space1 === -1) return null;
  const tagsPart = raw.substring(1, space1);
  const rest1 = raw.substring(space1 + 1).trimStart();

  if (!rest1.startsWith(':')) return null;
  const space2 = rest1.indexOf(' ');
  if (space2 === -1) return null;
  const prefixPart = rest1.substring(1, space2);
  const rest2 = rest1.substring(space2 + 1).trimStart();

  const space3 = rest2.indexOf(' ');
  let command = "";
  let rest3 = "";
  if (space3 === -1) {
    command = rest2.trim();
  } else {
    command = rest2.substring(0, space3);
    rest3 = rest2.substring(space3 + 1);
  }

  let channel = "";
  let message = "";
  const trimmedRest3 = rest3.trimStart();
  const space4 = trimmedRest3.indexOf(' :');
  if (space4 !== -1) {
    channel = trimmedRest3.substring(0, space4).trim();
    message = trimmedRest3.substring(space4 + 2);
  } else if (trimmedRest3.startsWith(':')) {
    message = trimmedRest3.substring(1);
  } else {
    const paramSep = trimmedRest3.indexOf(' ');
    if (paramSep !== -1) {
      channel = trimmedRest3.substring(0, paramSep).trim();
      message = trimmedRest3.substring(paramSep + 1).trimStart();
    } else {
      channel = trimmedRest3.trim();
    }
  }

  const tags: Record<string, string> = {};
  tagsPart.split(';').forEach(t => {
    if (!t) return;
    const eqIdx = t.indexOf('=');
    if (eqIdx !== -1) {
      const k = t.substring(0, eqIdx);
      const v = unescapeIrcTagValue(t.substring(eqIdx + 1));
      tags[k] = v;
    } else {
      tags[t] = "";
    }
  });

  const username = prefixPart.split('!')[0];

  return { tags, username, command, channel, message };
}

export function appendBroadcastEvent(channelLogin: string, event: ChatBroadcastEvent) {
  const session = state.activeDownloadSessions[channelLogin];
  if (!session || session.isStopped) return;

  if (!event.type) {
    event.type = event.event_type;
  }
  if (!event.source) {
    event.source = ['clearchat', 'clearmsg', 'roomstate'].includes(event.event_type) ? 'irc' : 'pubsub';
  }

  if (!session.eventExistingIds) {
    session.eventExistingIds = new Set<string>();
  }
  if (session.eventExistingIds.has(event._id)) return;
  session.eventExistingIds.add(event._id);
  session.eventsWritten = (session.eventsWritten || 0) + 1;
  emitSessionsDelta();

  const sidecarPath = session.eventsFilePath || (session.chatFilePath ? getEventsSidecarPath(session.chatFilePath) : "");
  if (sidecarPath) {
    session.eventsFilePath = sidecarPath;
    enqueueBroadcastEventWrite(sidecarPath, event);
  }
}

export function parseBadges(badgesTag: string) {
  if (!badgesTag) return [];
  return badgesTag.split(',').map(b => {
    const [id, version] = b.split('/');
    return { _id: id, version };
  });
}

export function buildFragments(message: string, emotesTag: string) {
  if (!emotesTag) return [{ text: message }];
  
  const placements: { start: number, end: number, id: string }[] = [];
  const emoteGroups = emotesTag.split('/');
  for (const group of emoteGroups) {
    const [id, positions] = group.split(':');
    if (!positions) continue;
    for (const pos of positions.split(',')) {
      const [start, end] = pos.split('-');
      placements.push({ start: parseInt(start), end: parseInt(end), id });
    }
  }
  
  placements.sort((a, b) => a.start - b.start);
  
  const fragments = [];
  let currentIndex = 0;
  
  for (const p of placements) {
    if (p.start > currentIndex) {
      fragments.push({ text: message.substring(currentIndex, p.start) });
    }
    // Prevent out of bounds or negative indices
    if (p.start >= 0 && p.end < message.length && p.start <= p.end) {
      fragments.push({
        text: message.substring(p.start, p.end + 1),
        emoticon: { emoticon_id: p.id, emoticon_set_id: "" }
      });
    }
    currentIndex = p.end + 1;
  }
  
  if (currentIndex < message.length) {
    fragments.push({ text: message.substring(currentIndex) });
  }
  
  // Clean up any stray unpaired surrogates that might have sneaked in from other places
  for (const frag of fragments) {
     if (frag.text && typeof frag.text.toWellFormed === 'function') {
         frag.text = frag.text.toWellFormed();
     } else if (frag.text) {
         frag.text = frag.text.replace(/[\uD800-\uDFFF]/g, '');
     }
  }
  
  return fragments;
}

  export async function downloadVodChat(
    channelLogin: string, 
    folderPath: string, 
    isBackfill: boolean = false, 
    chatFilePathOverride?: string, 
    startOffset: number = 0, 
    appendMode: boolean = false, 
    initialCommentsWritten: number = 0,
    maxOffset?: number,
    existingIds?: Set<string>
  ) {
    const taskId = `vod_chat_${Date.now()}`;
    if (!isBackfill) {
      updateTask(taskId, "Downloading VOD Chat", "Initializing...", "running", true, [{ label: "Cancel", value: "cancel" }]);
    }
    addLog(`[Chat] Starting VOD chat download for ${channelLogin}...`);
    
    let chatStream: fs.WriteStream | undefined;
    const backfillComments: any[] = [];

    try {
      // 1. Get User ID and Latest VOD
      if (!isBackfill) {
        updateTask(taskId, "Downloading VOD Chat", "Fetching VOD info...", "running", true, [{ label: "Cancel", value: "cancel" }]);
      }
      const userQuery = await fetchRecentVods(channelLogin, 1);

      const user = userQuery.data?.data?.user;
      if (!user) throw new Error("Could not fetch user ID.");
      const twitchId = user.id;

      const latestVod = user.videos?.edges?.[0]?.node;
      if (!latestVod) {
         addLog(`[Chat] No VOD found for ${channelLogin}. Skipping VOD chat download.`);
         if (!isBackfill) removeTask(taskId);
         return null;
      }

      const vodId = latestVod.id;
      const videoLength = latestVod.lengthSeconds || 0;
      if (!isBackfill) {
        updateTask(taskId, "Downloading VOD Chat", `Found VOD ID: ${vodId}. Starting message download...`, "running", true, [{ label: "Cancel", value: "cancel" }]);
      }

      // 3. Fetch Chat Messages
      const processedIds = new Set<string>();
      const vodUsedEmotes = new Map<string, string>();
      const vodUsedBadges = new Map<string, Set<string>>();
      let cursor = "";
      let contentOffset = startOffset || 0.0;
      let pageCount = 0;
      let emptyOffsetJumps = 0;
      let stalledPages = 0;
      let consecutiveNetworkErrors = 0;
      let useCursor = true;
      let commentsWritten = initialCommentsWritten || 0;

      if (!isBackfill) {
        const chatFilePath = chatFilePathOverride || path.join(folderPath, `vod_chat.json`);
        chatStream = fs.createWriteStream(chatFilePath, { flags: appendMode ? 'a' : 'w' });

        if (!appendMode) {
          // Write JSON Header
          const headerObj = {
            FileInfo: {
              Version: { Major: 1, Minor: 5, Patch: 3 },
              CreatedAt: new Date().toISOString(),
              UpdatedAt: new Date().toISOString()
            },
            streamer: { name: channelLogin, id: parseInt(twitchId, 10) || 0 },
            video: {
              title: latestVod.title,
              description: "",
              id: vodId,
              created_at: latestVod.createdAt,
              start: 0,
              end: videoLength,
              length: videoLength,
              viewCount: 0,
              game: latestVod.game?.name || ""
            }
          };
          chatStream.write(JSON.stringify(headerObj).slice(0, -1) + ',"comments":[');
        }
      }

      while (true) {
        if (!isBackfill) {
          if (!state.activeTasks[taskId]) {
            addLog(`[Chat] Download task removed.`);
            chatStream?.end();
            throw new Error("Task removed");
          }
          if (state.activeTasks[taskId].cancelled) {
            addLog(`[Chat] Download cancelled by user.`);
            chatStream?.end();
            throw new Error("Cancelled by user");
          }
        } else {
          if (!state.activeDownloadSessions[channelLogin]) {
            addLog(`[Chat] Download session removed. Stopping backfill.`);
            throw new Error("Session removed");
          }
        }

        let chatQuery: any;
        try {
          if (cursor && useCursor) {
            chatQuery = await postTwitchGql({
              query: `query($vodId: ID!, $after: Cursor!) { video(id: $vodId) { comments(first: 100, after: $after) { edges { cursor node { id createdAt contentOffsetSeconds commenter { id login displayName } message { fragments { text emote { emoteID from } } userBadges { setID version } userColor } } } pageInfo { hasNextPage } } } }`,
              variables: { vodId, after: cursor }
            });
          } else {
            chatQuery = await postTwitchGql({
              query: `query($vodId: ID!, $offset: Int!) { video(id: $vodId) { comments(first: 100, contentOffsetSeconds: $offset) { edges { cursor node { id createdAt contentOffsetSeconds commenter { id login displayName } message { fragments { text emote { emoteID from } } userBadges { setID version } userColor } } } pageInfo { hasNextPage } } } }`,
              variables: { vodId, offset: Math.floor(contentOffset) }
            });
          }
          consecutiveNetworkErrors = 0;
        } catch (err: any) {
          consecutiveNetworkErrors++;
          if (consecutiveNetworkErrors >= 10 || (videoLength > 0 && contentOffset >= videoLength)) {
            addLog(`[Chat] Stopping VOD chat download after ${consecutiveNetworkErrors} consecutive network errors at offset ${contentOffset}s (${err.message}).`);
            break;
          }
          addLog(`[Chat] Network error at offset ${contentOffset}: ${err.message}. Retrying (${consecutiveNetworkErrors}/10)...`);
          await new Promise(resolve => setTimeout(resolve, 2000));
          if (cursor && useCursor) {
            cursor = "";
            contentOffset = Math.floor(contentOffset) + 1;
          } else {
            contentOffset = Math.floor(contentOffset) + 10;
          }
          continue;
        }

        const videoNode = chatQuery.data?.data?.video;
        if (!videoNode || !videoNode.comments) {
          if (chatQuery.data?.errors) {
            const errorMsg = JSON.stringify(chatQuery.data.errors);
            
            if (errorMsg.includes("failed integrity check")) {
               if (useCursor) {
                 addLog(`[Chat] Notice: VOD chat is incomplete or live. Switching to offset-based pagination.`);
                 useCursor = false;
               }
               cursor = "";
               continue;
            } else {
               addLog(`[Chat] GraphQL Error at offset ${contentOffset}: ${errorMsg}`);
            }
          }
          if (cursor && useCursor) {
            addLog(`[Chat] API error with cursor at offset ${contentOffset}. Dropping cursor and retrying...`);
            cursor = "";
            contentOffset = Math.floor(contentOffset) + 1;
            continue;
          } else if (videoLength > 0 && contentOffset < videoLength - 10) {
            addLog(`[Chat] API returned null at offset ${contentOffset}. Skipping forward 10s...`);
            contentOffset += 10;
            emptyOffsetJumps++;
            if (emptyOffsetJumps > 500) {
              addLog(`[Chat] Too many empty jumps. Ending chat download.`);
              break;
            }
            continue;
          } else {
            addLog(`[Chat] API returned null/error at offset ${contentOffset}. Ending.`);
            break;
          }
        }

        const edges = videoNode.comments.edges;
        const effectiveUpperOffset =
          maxOffset !== undefined
            ? maxOffset
            : videoLength > 0
            ? videoLength - 10
            : 0;
        
        if (edges.length === 0) {
          if (effectiveUpperOffset > 0 && contentOffset < effectiveUpperOffset) {
            contentOffset += 10;
            cursor = "";
            emptyOffsetJumps++;
            if (emptyOffsetJumps > 500 || (maxOffset !== undefined && emptyOffsetJumps >= 5)) {
              addLog(`[Chat] Reached end of available VOD chat index at offset ${contentOffset}s. Ending chat download.`);
              break;
            }
            continue;
          } else {
            break;
          }
        }
        
        emptyOffsetJumps = 0;
        const requestedOffset = contentOffset;
        let maxPageOffset = -Infinity;
        let newMessagesCount = 0;

        let reachedMaxOffset = false;

        for (const edge of edges) {
          const node = edge.node;
          cursor = edge.cursor;
          contentOffset = node.contentOffsetSeconds;
          if (node.contentOffsetSeconds > maxPageOffset) {
            maxPageOffset = node.contentOffsetSeconds;
          }

          if (maxOffset !== undefined && node.contentOffsetSeconds > maxOffset) {
            reachedMaxOffset = true;
            break;
          }

          if (!node.commenter || processedIds.has(node.id) || (existingIds && existingIds.has(node.id))) continue;
          processedIds.add(node.id);
          newMessagesCount++;

          const tdComment = {
            _id: node.id,
            created_at: node.createdAt,
            updated_at: node.createdAt,
            channel_id: twitchId,
            content_type: "video",
            content_id: vodId,
            content_offset_seconds: node.contentOffsetSeconds,
            commenter: {
              display_name: node.commenter.displayName,
              _id: node.commenter.id,
              name: node.commenter.login,
              type: "user",
              bio: "",
              created_at: node.createdAt,
              updated_at: node.createdAt,
              logo: ""
            },
            source: "chat",
            state: "published",
            message: {
              body: node.message.fragments.map((f: any) => f.text).join(""),
              fragments: node.message.fragments.map((f: any) => ({
                text: f.text,
                emoticon: f.emote ? {
                  emoticon_id: f.emote.emoteID,
                  emoticon_set_id: ""
                } : null
              })),
              is_action: false,
              user_badges: node.message.userBadges ? node.message.userBadges.map((b: any) => ({
                _id: b.setID,
                version: b.version
              })) : [],
              user_color: node.message.userColor || null,
              user_notice_params: {}
            }
          };

          extractUsedEmotesAndBadgesFromComments([tdComment], undefined, vodUsedEmotes, vodUsedBadges);
          
          if (isBackfill) {
            backfillComments.push(tdComment);
          } else {
            if (commentsWritten > 0) {
              chatStream?.write(',');
            }
            chatStream?.write(JSON.stringify(tdComment));
          }
          commentsWritten++;
        }

        if (reachedMaxOffset) {
          addLog(`[Chat Backfill] Reached gap upper boundary at ${contentOffset.toFixed(1)}s. Finished gap backfill.`);
          break;
        }

        const hasNextPage = videoNode.comments.pageInfo.hasNextPage;
        const didStallAtTail = newMessagesCount === 0 && maxPageOffset <= requestedOffset;

        if (didStallAtTail && (!hasNextPage || !useCursor)) {
          stalledPages++;
          if (stalledPages >= 3) {
            addLog(`[Chat] VOD chat index paused at offset ${Math.round(maxPageOffset)}s (no newer indexed comments yet). Ending pagination cleanly.`);
            break;
          }
          const nextProbeOffset = Math.max(Math.floor(requestedOffset), Math.floor(maxPageOffset)) + 10;
          if (maxOffset !== undefined && nextProbeOffset > maxOffset) {
            addLog(`[Chat Backfill] Reached current VOD chat index edge at ${Math.round(maxPageOffset)}s (target upper bound: ${Math.round(maxOffset)}s).`);
            break;
          }
          contentOffset = nextProbeOffset;
          cursor = "";
        } else {
          if (newMessagesCount > 0 || maxPageOffset > requestedOffset) {
            stalledPages = 0;
          }
          if (newMessagesCount === 0 && !useCursor) {
            contentOffset = Math.max(Math.floor(requestedOffset), Math.floor(contentOffset)) + 1;
          }
          if (!hasNextPage) {
            if (effectiveUpperOffset > 0 && contentOffset < effectiveUpperOffset) {
              contentOffset = Math.max(Math.floor(requestedOffset), Math.floor(contentOffset)) + 1;
              cursor = "";
            } else {
              break;
            }
          }
        }

        pageCount++;
        if (pageCount % 50 === 0) {
          if (isBackfill) {
            addLog(`[Chat Backfill] Fetched ${backfillComments.length} new message(s) so far (Offset: ${contentOffset}s)`);
          } else {
            addLog(`[Chat] Downloaded ${commentsWritten} messages (Offset: ${contentOffset}s)`);
            updateTask(taskId, "Downloading VOD Chat", `Downloaded ${commentsWritten} messages so far...`, "running", true, [{ label: "Cancel", value: "cancel" }]);
          }
        }
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      if (!isBackfill) {
        updateTask(taskId, "Downloading VOD Chat", `Downloaded ${commentsWritten} total messages. Embedding emotes & badges...`);
        addLog(`[Chat] Finished downloading ${commentsWritten} messages.`);
      } else {
        addLog(`[Chat Backfill] Finished fetching ${backfillComments.length} new message(s) from VOD.`);
      }

      if (isBackfill) {
        return { backfillComments, commentsWritten, processedIds, videoLength, vodUsedEmotes, vodUsedBadges };
      }

      const dummyMessage = {
        _id: "dummy-end-message",
        created_at: new Date().toISOString(),
        channel_id: "",
        content_type: "video",
        content_id: "",
        content_offset_seconds: Math.floor(videoLength),
        commenter: {
          display_name: "System",
          _id: "0",
          name: "system",
          type: "user",
          bio: "",
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
          logo: ""
        },
        source: "chat",
        state: "published",
        message: {
          body: "",
          fragments: [{ text: "", emoticon: null }],
          is_action: false,
          user_badges: [],
          user_color: "#000000"
        }
      };

      const prefix = commentsWritten === 0 ? "" : ",";
      chatStream?.write(prefix + JSON.stringify(dummyMessage));
      commentsWritten++;

      const [firstPartyEmotes, twitchBadges] = await Promise.all([
        fetchFirstPartyEmotesFromMap(vodUsedEmotes),
        fetchTwitchBadgesFromMap(channelLogin, twitchId, vodUsedBadges)
      ]);

      // 4. Construct Final JSON (only emit embeddedData when real Base64 image bytes are present)
      const vodEmbeddedData = sanitizeEmbeddedData({
        thirdParty: [],
        firstParty: firstPartyEmotes,
        twitchBadges,
      });
      if (vodEmbeddedData) {
        chatStream?.write('],"embeddedData":' + JSON.stringify(vodEmbeddedData) + '}');
      } else {
        chatStream?.write(']}');
      }
      
      chatStream?.end();
      addLog(`[Chat] Successfully saved vod_chat.json to ${folderPath} (${commentsWritten} messages)`);
      updateTask(taskId, `VOD Chat Downloaded (${channelLogin})`, `Saved to ${folderPath}`, "success", false, [
        { label: "Render Chat", value: "render_chat" },
        { label: "Open Folder", value: "open_folder" },
        { label: "Close", value: "dismiss" }
      ]);
      state.activeTasks[taskId].folderPath = folderPath;
      state.activeTasks[taskId].channelLogin = channelLogin;
      return null;
    } catch (err: any) {
      addLog(`[Chat] Error downloading VOD chat: ${err.message}`);
      if (!isBackfill) removeTask(taskId);
      
      try {
        if (typeof chatStream !== 'undefined' && chatStream && !chatStream.closed) {
          chatStream.destroy();
        }
      } catch (e) {}

      if (!isBackfill && !chatFilePathOverride) {
        const chatFilePath = path.join(folderPath, `vod_chat.json`);
        if (fs.existsSync(chatFilePath)) {
          try {
            fs.unlinkSync(chatFilePath);
          } catch (e) {}
        }
      }
      return null;
    }
  }

  /**
   * Downloads Twitch VOD comments for a specific `vodId` and `[startOffsetSec, endOffsetSec]` window,
   * normalizes `content_offset_seconds` to `0.0s` relative to `startOffsetSec`, embeds 1st-party Twitch
   * emotes/badges + 3rd-party 7TV/BTTV/FFZ/Giphy emotes, and writes a TwitchDownloader/ChatRenderCLI
   * schema-compliant `.json` file atomically.
   */
  export async function downloadTargetVodChatSlice(params: {
    vodId: string;
    channelLogin: string;
    streamerId: string | number;
    vodTitle: string;
    vodCreatedAt: string;
    vodTotalLengthSec: number;
    gameName: string;
    outputFilePath: string;
    startOffsetSec: number;
    endOffsetSec: number;
    targetDurationSec?: number;
    preloadedThirdPartyEmotes?: any[];
    isCancelled?: () => boolean;
    onProgress?: (messagesDownloaded: number, currentOffsetSec: number) => void;
  }): Promise<{ messageCount: number; outputFilePath: string }> {
    const {
      vodId,
      channelLogin,
      streamerId,
      vodTitle,
      vodCreatedAt,
      vodTotalLengthSec,
      gameName,
      outputFilePath,
      startOffsetSec,
      endOffsetSec,
      targetDurationSec,
      preloadedThirdPartyEmotes,
      isCancelled,
      onProgress,
    } = params;

    const cleanVodId = String(vodId).trim().replace(/^v/i, "");
    const twitchIdStr = String(streamerId || "0").trim();
    const sliceStart = Math.max(0, startOffsetSec || 0);
    const sliceEnd =
      endOffsetSec > sliceStart
        ? endOffsetSec
        : Math.max(sliceStart + 1, vodTotalLengthSec || sliceStart + 1);

    const thirdPartyEmotes: any[] = filterEmbeddedEntriesWithBytes(preloadedThirdPartyEmotes);

    const sliceComments: any[] = [];
    const processedIds = new Set<string>();
    const vodUsedEmotes = new Map<string, string>();
    const vodUsedBadges = new Map<string, Set<string>>();

    let cursor = "";
    let contentOffset = Math.floor(sliceStart);
    let pageCount = 0;
    let emptyOffsetJumps = 0;
    let stalledPages = 0;
    let consecutiveNetworkErrors = 0;
    let useCursor = true;

    while (true) {
      if (isCancelled?.()) {
        throw new Error("Cancelled by user");
      }

      let chatQuery: any;
      try {
        if (cursor && useCursor) {
          chatQuery = await postTwitchGql({
            query: `query($vodId: ID!, $after: Cursor!) { video(id: $vodId) { comments(first: 100, after: $after) { edges { cursor node { id createdAt contentOffsetSeconds commenter { id login displayName } message { fragments { text emote { emoteID from } } userBadges { setID version } userColor } } } pageInfo { hasNextPage } } } }`,
            variables: { vodId: cleanVodId, after: cursor },
          });
        } else {
          chatQuery = await postTwitchGql({
            query: `query($vodId: ID!, $offset: Int!) { video(id: $vodId) { comments(first: 100, contentOffsetSeconds: $offset) { edges { cursor node { id createdAt contentOffsetSeconds commenter { id login displayName } message { fragments { text emote { emoteID from } } userBadges { setID version } userColor } } } pageInfo { hasNextPage } } } }`,
            variables: { vodId: cleanVodId, offset: Math.floor(contentOffset) },
          });
        }
        consecutiveNetworkErrors = 0;
      } catch (err: any) {
        if (isCancelled?.()) {
          throw new Error("Cancelled by user");
        }
        consecutiveNetworkErrors++;
        if (consecutiveNetworkErrors >= 10 || contentOffset >= sliceEnd) {
          addLog(
            `[VOD Browser Chat] Stopping chat pagination after ${consecutiveNetworkErrors} network errors at offset ${contentOffset}s (${err.message}).`
          );
          break;
        }
        await new Promise((r) => setTimeout(r, 1500));
        if (cursor && useCursor) {
          cursor = "";
          contentOffset = Math.floor(contentOffset) + 1;
        } else {
          contentOffset = Math.floor(contentOffset) + 10;
        }
        continue;
      }

      const videoNode = chatQuery.data?.data?.video;
      if (!videoNode || !videoNode.comments) {
        if (chatQuery.data?.errors) {
          const errorMsg = JSON.stringify(chatQuery.data.errors);
          if (errorMsg.includes("failed integrity check")) {
            if (useCursor) {
              addLog(
                `[VOD Browser Chat] VOD v${cleanVodId} is live or indexing; switching to offset-based chat pagination.`
              );
              useCursor = false;
            }
            cursor = "";
            continue;
          }
        }
        if (cursor && useCursor) {
          cursor = "";
          contentOffset = Math.floor(contentOffset) + 1;
          continue;
        } else if (contentOffset < sliceEnd - 10) {
          contentOffset += 10;
          emptyOffsetJumps++;
          if (emptyOffsetJumps > 500) break;
          continue;
        } else {
          break;
        }
      }

      const edges = videoNode.comments.edges || [];
      if (edges.length === 0) {
        if (contentOffset < sliceEnd - 10) {
          contentOffset += 10;
          cursor = "";
          emptyOffsetJumps++;
          if (emptyOffsetJumps > 500) break;
          continue;
        } else {
          break;
        }
      }

      emptyOffsetJumps = 0;
      const requestedOffset = contentOffset;
      let maxPageOffset = -Infinity;
      let newMessagesCount = 0;
      let reachedUpperBound = false;

      for (const edge of edges) {
        const node = edge.node;
        cursor = edge.cursor;
        contentOffset = node.contentOffsetSeconds;
        if (node.contentOffsetSeconds > maxPageOffset) {
          maxPageOffset = node.contentOffsetSeconds;
        }

        if (node.contentOffsetSeconds > sliceEnd) {
          reachedUpperBound = true;
          break;
        }
        if (node.contentOffsetSeconds < sliceStart) {
          continue;
        }
        if (!node.commenter || processedIds.has(node.id)) {
          continue;
        }

        processedIds.add(node.id);
        newMessagesCount++;

        const normalizedOffset = Math.max(
          0,
          parseFloat((node.contentOffsetSeconds - sliceStart).toFixed(3))
        );

        const tdComment = {
          _id: node.id,
          created_at: node.createdAt,
          updated_at: node.createdAt,
          channel_id: twitchIdStr,
          content_type: "video",
          content_id: cleanVodId,
          content_offset_seconds: normalizedOffset,
          commenter: {
            display_name: node.commenter.displayName,
            _id: node.commenter.id,
            name: node.commenter.login,
            type: "user",
            bio: null,
            created_at: node.createdAt,
            updated_at: node.createdAt,
            logo: "",
          },
          source: "chat",
          state: "published",
          message: {
            body: node.message.fragments.map((f: any) => f.text).join(""),
            fragments: node.message.fragments.map((f: any) => ({
              text: f.text,
              emoticon: f.emote
                ? {
                    emoticon_id: f.emote.emoteID,
                    emoticon_set_id: "",
                  }
                : null,
            })),
            is_action: false,
            user_badges: node.message.userBadges
              ? node.message.userBadges.map((b: any) => ({
                  _id: b.setID,
                  version: b.version,
                }))
              : [],
            user_color: node.message.userColor || null,
            user_notice_params: {},
          },
        };

        extractUsedEmotesAndBadgesFromComments(
          [tdComment],
          undefined,
          vodUsedEmotes,
          vodUsedBadges
        );
        sliceComments.push(tdComment);
      }

      if (reachedUpperBound) {
        break;
      }

      const hasNextPage = videoNode.comments.pageInfo?.hasNextPage;
      const didStallAtTail = newMessagesCount === 0 && maxPageOffset <= requestedOffset;

      if (didStallAtTail && (!hasNextPage || !useCursor)) {
        stalledPages++;
        if (stalledPages >= 3) {
          break;
        }
        const nextProbe = Math.max(Math.floor(requestedOffset), Math.floor(maxPageOffset)) + 10;
        if (nextProbe > sliceEnd) {
          break;
        }
        contentOffset = nextProbe;
        cursor = "";
      } else {
        if (newMessagesCount > 0 || maxPageOffset > requestedOffset) {
          stalledPages = 0;
        }
        if (newMessagesCount === 0 && !useCursor) {
          contentOffset = Math.max(Math.floor(requestedOffset), Math.floor(contentOffset)) + 1;
        }
        if (!hasNextPage) {
          if (contentOffset < sliceEnd - 10) {
            contentOffset = Math.max(Math.floor(requestedOffset), Math.floor(contentOffset)) + 1;
            cursor = "";
          } else {
            break;
          }
        }
      }

      pageCount++;
      if (pageCount % 25 === 0) {
        onProgress?.(sliceComments.length, contentOffset);
      }
      await new Promise((r) => setTimeout(r, 35));
    }

    onProgress?.(sliceComments.length, sliceEnd);

    const computedDuration =
      targetDurationSec && targetDurationSec > 0
        ? targetDurationSec
        : Math.max(
            1,
            Math.round(sliceEnd - sliceStart),
            sliceComments.length > 0
              ? Math.ceil(
                  sliceComments[sliceComments.length - 1].content_offset_seconds || 1
                )
              : 1
          );

    const payload = normalizeTwitchDownloaderSchema(
      {
        comments: sliceComments,
        events: [],
      },
      {
        channelLogin,
        streamerId: twitchIdStr,
        streamId: cleanVodId,
        title: vodTitle || "",
        createdAt: vodCreatedAt || new Date().toISOString(),
        gameName: gameName || "",
        durationSec: computedDuration,
        thirdPartyEmotes,
      }
    );

    await populateEmbeddedDataForChat(
      payload,
      payload.streamer.name,
      payload.streamer.id
    );

    await writeJsonAtomic(outputFilePath, payload);
    addLog(
      `[VOD Browser Chat] Saved ${path.basename(outputFilePath)} (${sliceComments.length.toLocaleString()} messages, duration: ${computedDuration}s).`
    );

    return {
      messageCount: sliceComments.length,
      outputFilePath,
    };
  }

  /**
   * Validate and repair corrupted or concatenated chat JSON files, or seal uncompiled
   * `.comments.jsonl` journals for stopped sessions.
   * Reconstructs a valid schema for TwitchDownloaderCLI and chat rendering.
   */
  export async function repairChatJsonFile(filePath: string): Promise<boolean> {
    if (!filePath) return false;
    try {
      const resolvedTarget = path.resolve(filePath);
      const activeOpenSession = Object.values(state.activeDownloadSessions).find(
        (s: any) =>
          s &&
          !s.isStopped &&
          s.chatStream &&
          s.chatFilePath &&
          path.resolve(s.chatFilePath) === resolvedTarget
      );
      if (activeOpenSession) {
        addLog(`[Chat Repair] Skipping in-place file seal on active open live chat journal: ${path.basename(filePath)} (@${activeOpenSession.channel}).`);
        return true;
      }

      const journalPath = getCommentsJournalPath(filePath);
      if (fs.existsSync(journalPath)) {
        const sealed = await sealMasterChatFileFromJournal(filePath);
        if (sealed) {
          addLog(`[Chat Repair] Sealed append-only chat journal into ${path.basename(filePath)} (${sealed.commentCount} comments, ${sealed.eventCount} events).`);
          return true;
        }
      }

      if (!fs.existsSync(filePath)) return false;

      const raw = await fs.promises.readFile(filePath, 'utf8');
      let parsed: any = null;
      let needsResave = false;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {}

      if (parsed && Array.isArray(parsed.comments)) {
        if (!parsed.FileInfo) needsResave = true;
        if (!parsed.streamer || typeof parsed.streamer.id !== 'number' || isNaN(parsed.streamer.id)) {
          needsResave = true;
        }
        const mergedEvents = readBroadcastEventsForChatFile(filePath, parsed);
        if (mergedEvents.length > 0 && (!Array.isArray(parsed.events) || parsed.events.length !== mergedEvents.length)) {
          parsed.events = mergedEvents;
          needsResave = true;
        }
        const hasDatalessEmbedded =
          Array.isArray(parsed.emotes) ||
          (Array.isArray(parsed.embeddedData?.thirdParty) &&
            parsed.embeddedData.thirdParty.length !==
              filterEmbeddedEntriesWithBytes(parsed.embeddedData.thirdParty).length) ||
          (Array.isArray(parsed.embeddedData?.firstParty) &&
            parsed.embeddedData.firstParty.length !==
              filterEmbeddedEntriesWithBytes(parsed.embeddedData.firstParty).length) ||
          (parsed.embeddedData !== undefined &&
            parsed.embeddedData !== null &&
            !sanitizeEmbeddedData(parsed.embeddedData));
        if (hasDatalessEmbedded) needsResave = true;

        if (needsResave) {
          const normalized = normalizeTwitchDownloaderSchema(parsed);
          await writeJsonAtomic(filePath, normalized);
          addLog(`[Chat Repair] Sanitized header structure (streamer.id: ${normalized.streamer.id}) in ${path.basename(filePath)}.`);
        }
        return true;
      }

      addLog(`[Chat Repair] Malformed JSON detected in ${path.basename(filePath)}. Reconstructing valid chat structure...`);

      const cleanChatObj = safeParseChatData(raw, filePath);
      if (!cleanChatObj || !Array.isArray(cleanChatObj.comments)) {
        throw new Error("Unable to extract comments from file");
      }

      const normalized = normalizeTwitchDownloaderSchema(cleanChatObj);
      await writeJsonAtomic(filePath, normalized);
      addLog(`[Chat Repair] Successfully repaired ${path.basename(filePath)} (${normalized.comments.length} comments recovered).`);
      return true;
    } catch (err: any) {
      addLog(`[Chat Repair Error] Failed to repair ${path.basename(filePath)}: ${err.message}`);
      return false;
    }
  }

  /**
   * Pre-flight sanitizer for chat JSON files before passing to ChatRenderCLI / TwitchDownloaderCLI.
   * Strictly enforces .NET System.Int32 streamer.id, normalized events, and strips dataless embeddedData stubs.
   */
  export async function sanitizeChatJsonForRendering(filePath: string): Promise<void> {
    if (!fs.existsSync(filePath)) return;
    try {
      const raw = await fs.promises.readFile(filePath, 'utf8');
      const isTempRenderFile = path.basename(filePath).startsWith('temp_render_');
      const data = safeParseChatData(raw, isTempRenderFile ? undefined : filePath);
      if (!data) return;

      const hasUnnormalizedEvents =
        !Array.isArray(data.events) ||
        data.events.some((evt: any) => !evt || !evt.event_type);

      const hasDatalessEmbedded =
        Array.isArray(data.emotes) ||
        (Array.isArray(data.embeddedData?.thirdParty) &&
          data.embeddedData.thirdParty.length !==
            filterEmbeddedEntriesWithBytes(data.embeddedData.thirdParty).length) ||
        (Array.isArray(data.embeddedData?.firstParty) &&
          data.embeddedData.firstParty.length !==
            filterEmbeddedEntriesWithBytes(data.embeddedData.firstParty).length) ||
        (Array.isArray(data.embeddedData?.twitchBadges) &&
          data.embeddedData.twitchBadges.length !==
            filterEmbeddedBadgesWithBytes(data.embeddedData.twitchBadges).length) ||
        (data.embeddedData !== undefined &&
          data.embeddedData !== null &&
          !sanitizeEmbeddedData(data.embeddedData));

      const needsUpdate =
        !data.FileInfo ||
        !data.streamer ||
        typeof data.streamer.id !== 'number' ||
        isNaN(data.streamer.id) ||
        hasDatalessEmbedded ||
        hasUnnormalizedEvents;

      if (needsUpdate) {
        const normalized = normalizeTwitchDownloaderSchema(data);
        await writeJsonAtomic(filePath, normalized);
        addLog(`[Render Sanitizer] Pre-flight verified and updated ${path.basename(filePath)} (streamer.id=${normalized.streamer.id}, events=${normalized.events.length}).`);
      }
    } catch (err: any) {
      addLog(`[Render Sanitizer] Warning: Pre-flight sanitization check for ${path.basename(filePath)}: ${err.message}`);
    }
  }

  /**
   * Detects whether a chat JSON file contains some or all messages originating from a Twitch VOD chat download
   * (where timestamps are quantized to whole integer seconds) vs. purely live IRC WebSocket chat.
   */
  export function hasVodChatMessages(chatFile: string, chatData: any): boolean {
    if (/vod_chat|vod_backfill|vod_broadcast/i.test(chatFile)) {
      return true;
    }
    if (!chatData || !Array.isArray(chatData.comments)) {
      return false;
    }
    const realComments = chatData.comments.filter(
      (c: any) => c && c._id !== "dummy-end-message" && !isFrameZeroSeededComment(c)
    );
    if (realComments.length === 0) {
      return false;
    }

    const headerVideoId = chatData.video?.id ? String(chatData.video.id) : "";
    let integerOffsetCount = 0;

    for (const c of realComments) {
      // 1. VOD GQL comments & TwitchDownloaderCLI VOD comments explicitly set `emoticon: null` on text fragments,
      // whereas live IRC comments built via buildFragments() omit the `emoticon` key on plain-text fragments.
      const frags = c?.message?.fragments;
      if (Array.isArray(frags)) {
        for (const f of frags) {
          if (f && Object.prototype.hasOwnProperty.call(f, "emoticon") && f.emoticon === null) {
            return true;
          }
        }
      }

      // 2. Backfilled VOD comments merged into a live stream chat file carry the VOD's content_id,
      // which differs from the live broadcast's streamId stored in video.id.
      if (headerVideoId && c.content_id && String(c.content_id) !== headerVideoId) {
        return true;
      }

      // 3. Track whole-integer content_offset_seconds (before syncOffset or drift scaling is applied).
      if (typeof c.content_offset_seconds === "number" && Number.isInteger(c.content_offset_seconds)) {
        integerOffsetCount++;
      }
    }

    // If a majority of comments have exact integer second offsets, it is a VOD chat log.
    if (realComments.length >= 3 && integerOffsetCount / realComments.length > 0.5) {
      return true;
    }

    return false;
  }

  const cancelledRenderTaskIds = new Set<string>();

  export interface RenderSegmentInput {
    filename: string;
    width: number;
    height: number;
    trimStartSec?: number | null;
    trimEndSec?: number | null;
    customOutputName?: string;
  }

  interface RenderJob {
    taskId: string;
    pipelineTaskId?: string;
    channelLogin: string;
    folderPath: string;
    segments: RenderSegmentInput[];
    autoCompositeOverride?: boolean;
    chatRenderOverrides?: Partial<ChatRenderConfig>;
    syncOffsetOverride?: number | null;
    resolve: () => void;
    reject: (err: any) => void;
  }

  const renderQueue: RenderJob[] = [];
  let isRenderRunning = false;

  function parseRenderPercent(text: string): number | null {
    const m = text.match(/(\d+(?:\.\d+)?)%/);
    return m ? Math.min(100, Math.max(0, parseFloat(m[1]))) : null;
  }

  function hasPipelineTask(pipelineTaskId?: string): pipelineTaskId is string {
    return Boolean(pipelineTaskId && state.activeTasks[pipelineTaskId]?.pipelineStages);
  }

  function markPipelineRenderCancelled(pipelineTaskId: string) {
    const parent = state.activeTasks[pipelineTaskId];
    if (!parent?.pipelineStages) return;
    const hasPendingComposite = parent.pipelineStages.some(
      (s) => s.key === "composite" && s.status === "pending"
    );
    if (hasPendingComposite) {
      updatePipelineStage(pipelineTaskId, "composite", {
        status: "skipped",
        detail: "Skipped",
        percent: null,
      });
    }
    updatePipelineStage(
      pipelineTaskId,
      "chat_render",
      { status: "cancelled", detail: "Cancelled by user", percent: null },
      {
        status: "cancelled",
        actionRequired: false,
        activeRenderTaskId: null,
        actions: [{ label: "Open Folder", value: "open_folder" }],
      }
    );
  }

  function isAutoCompositeEnabledForRender(
    channelLogin: string,
    folderPath: string,
    autoCompositeOverride?: boolean
  ): boolean {
    const cleaned = cleanChannelName(channelLogin || "");
    const matchingSession = Object.values(state.activeDownloadSessions || {}).find(
      (s) =>
        (s?.folderPath && path.resolve(s.folderPath).toLowerCase() === path.resolve(folderPath).toLowerCase()) ||
        (cleaned && cleanChannelName(s.channel) === cleaned)
    );
    const captureMode =
      matchingSession?.captureMode ||
      (cleaned ? state.config?.channelCaptureModes?.[cleaned] : undefined) ||
      "both";
    if (captureMode === "chat_only" || captureMode === "video_only") {
      return false;
    }
    if (autoCompositeOverride !== undefined) {
      return Boolean(autoCompositeOverride);
    }
    if (matchingSession && typeof matchingSession.autoComposite === "boolean") {
      return matchingSession.autoComposite;
    }
    if (cleaned && typeof state.config?.channelAutoComposite?.[cleaned] === "boolean") {
      return Boolean(state.config.channelAutoComposite[cleaned]);
    }
    return Boolean(state.config?.compositor?.autoComposite);
  }

  interface ActiveRenderController {
    renderTaskId: string;
    pipelineTaskId?: string;
    child: ChildProcess;
    ipcSupported: boolean;
    ipcReady: boolean;
    state: "running" | "pausing" | "paused" | "resuming";
    requestPause: () => Promise<{ ok: boolean; error?: string }>;
    requestResume: () => Promise<{ ok: boolean; error?: string }>;
    requestCancel: () => void;
  }

  const activeRenderControllers = new Map<string, ActiveRenderController>();

  function findActiveRenderController(taskId: string): ActiveRenderController | undefined {
    const direct = activeRenderControllers.get(taskId);
    if (direct) return direct;
    const parent = state.activeTasks[taskId];
    if (parent?.activeRenderTaskId) {
      const byChild = activeRenderControllers.get(parent.activeRenderTaskId);
      if (byChild) return byChild;
    }
    for (const ctrl of activeRenderControllers.values()) {
      if (ctrl.pipelineTaskId === taskId) return ctrl;
    }
    return undefined;
  }

  export async function pauseChatRenderTask(taskId: string): Promise<{ ok: boolean; error?: string }> {
    const ctrl = findActiveRenderController(taskId);
    if (!ctrl) {
      return { ok: false, error: "No active chat render process found for this task" };
    }
    if (!ctrl.ipcSupported) {
      return {
        ok: false,
        error: "Installed ChatRenderCLI does not support --ipc-control. Use Pause Queue to hold upcoming jobs.",
      };
    }
    await setProcessingQueuePaused(true, { silentLog: true });
    return ctrl.requestPause();
  }

  export async function resumeChatRenderTask(
    taskId: string,
    options?: { unpauseQueue?: boolean }
  ): Promise<{ ok: boolean; error?: string }> {
    const ctrl = findActiveRenderController(taskId);
    if (!ctrl) {
      // If the task is sitting paused in the render queue, unpausing the queue resumes it.
      const isQueued = renderQueue.some(
        (j) => j.taskId === taskId || j.pipelineTaskId === taskId
      );
      if (isQueued && isProcessingQueuePaused()) {
        await setProcessingQueuePaused(false, { resumePausedActiveJobs: true });
        return { ok: true };
      }
      return { ok: false, error: "No paused chat render found for this task" };
    }
    const res = await ctrl.requestResume();
    if (res.ok && options?.unpauseQueue !== false && isProcessingQueuePaused()) {
      await setProcessingQueuePaused(false, { resumePausedActiveJobs: false, silentLog: true });
    }
    return res;
  }

  export async function resumeAllPausedChatRenders(): Promise<number> {
    let count = 0;
    for (const ctrl of activeRenderControllers.values()) {
      if (ctrl.state === "paused" || ctrl.state === "pausing") {
        const res = await ctrl.requestResume();
        if (res.ok) count++;
      }
    }
    return count;
  }

  function refreshQueuedRenderTaskStatuses() {
    const queuePaused = isProcessingQueuePaused();
    const blockedByCompositor = isCompositorBlockingChatRender();
    renderQueue.forEach((qJob, idx) => {
      const detail = queuePaused
        ? `Paused in queue (Position #${idx + 1})`
        : blockedByCompositor
        ? `Waiting for GPU Compositor (Position #${idx + 1})...`
        : `Queued (Position #${idx + 1} in line)...`;
      const targetStatus = queuePaused ? "paused" : "running";
      if (hasPipelineTask(qJob.pipelineTaskId)) {
        updatePipelineStage(
          qJob.pipelineTaskId,
          "chat_render",
          { status: targetStatus, detail, percent: null },
          {
            status: targetStatus,
            actionRequired: false,
            canPause: null,
            pauseDisabledReason: null,
            pauseTransition: null,
            actions: [{ label: "Cancel", value: "cancel_render" }],
            activeRenderTaskId: qJob.taskId,
          }
        );
        return;
      }
      const qTask = state.activeTasks[qJob.taskId];
      if (qTask && (qTask.status === "running" || qTask.status === "paused")) {
        updateTask(
          qJob.taskId,
          qTask.name || "Rendering Chat",
          detail,
          targetStatus,
          false,
          [{ label: "Cancel", value: "cancel_render" }]
        );
      }
    });
  }

  export function abortChatProcess(taskId: string) {
    const parentPipeline =
      Object.values(state.activeTasks).find((t) => t.activeRenderTaskId === taskId) ||
      (state.activeTasks[taskId]?.activeRenderTaskId ? state.activeTasks[taskId] : undefined);
    const resolvedRenderId = parentPipeline?.activeRenderTaskId || taskId;

    cancelledRenderTaskIds.add(resolvedRenderId);
    if (state.activeTasks[resolvedRenderId]) {
      state.activeTasks[resolvedRenderId].cancelled = true;
    }

    const qIdx = renderQueue.findIndex((j) => j.taskId === resolvedRenderId);
    if (qIdx !== -1) {
      const [removedJob] = renderQueue.splice(qIdx, 1);
      addLog(`[Render Queue] Removed cancelled task ${resolvedRenderId} from render queue.`);
      if (hasPipelineTask(removedJob.pipelineTaskId)) {
        markPipelineRenderCancelled(removedJob.pipelineTaskId);
      } else if (parentPipeline?.pipelineStages) {
        markPipelineRenderCancelled(parentPipeline.id);
      } else {
        removeTask(resolvedRenderId);
      }
      removedJob.resolve();
      refreshQueuedRenderTaskStatuses();
      notifyHeavyJobIdle();
      return;
    }

    const ctrl = activeRenderControllers.get(resolvedRenderId);
    const child = ctrl?.child || state.activeProcesses[resolvedRenderId];
    if (ctrl) {
      try {
        ctrl.requestCancel();
      } catch {}
    }
    if (child && typeof child.kill === 'function') {
      const pid = child.pid;
      const wasPaused = ctrl?.state === "paused" || ctrl?.state === "pausing";
      try {
        if (!ctrl?.ipcSupported) {
          if (pid && process.platform === "win32") {
            // On Windows, child.kill('SIGTERM') terminates only the parent PID via TerminateProcess,
            // leaving child ffmpeg.exe workers orphaned. Tear down the entire process tree directly.
            void forceKillProcessTree(pid);
          } else {
            child.kill('SIGTERM');
          }
        }
        setTimeout(() => {
          try {
            if (child.exitCode === null) {
              if (pid && (wasPaused || process.platform === "win32")) {
                void forceKillProcessTree(pid);
              } else {
                child.kill('SIGKILL');
              }
            }
          } catch (e) {}
        }, ctrl?.ipcSupported ? 3000 : 1000);
      } catch (e) {}
      delete state.activeProcesses[resolvedRenderId];
    }
    activeRenderControllers.delete(resolvedRenderId);
    if (parentPipeline?.pipelineStages) {
      markPipelineRenderCancelled(parentPipeline.id);
    } else {
      removeTask(resolvedRenderId);
    }
    notifyHeavyJobIdle();
  }

  export function startChatRenderMultiple(
    channelLogin: string,
    folderPath: string,
    segments: RenderSegmentInput[],
    options?: {
      autoCompositeOverride?: boolean;
      pipelineTaskId?: string;
      chatRenderOverrides?: Partial<ChatRenderConfig>;
      syncOffsetOverride?: number | null;
    }
  ): Promise<void> {
    // When auto-composite is active on a multi-segment batch, split into 1 render job per segment
    // so Segment A renders -> immediately hands off to GPU Compositor -> finishes Segment A before
    // Segment B begins chat rendering.
    if (
      segments.length > 1 &&
      isAutoCompositeEnabledForRender(channelLogin, folderPath, options?.autoCompositeOverride)
    ) {
      return Promise.all(
        segments.map((seg, idx) =>
          startChatRenderMultiple(channelLogin, folderPath, [seg], {
            ...options,
            pipelineTaskId: idx === 0 ? options?.pipelineTaskId : undefined,
          })
        )
      ).then(() => undefined);
    }

    const taskId = `render_${Date.now()}_${Math.floor(Math.random() * 1000)}`;
    const pipelineTaskId =
      options?.pipelineTaskId && state.activeTasks[options.pipelineTaskId]?.pipelineStages
        ? options.pipelineTaskId
        : undefined;
    const initialFileLabel = segments.length === 1 && segments[0].filename 
      ? segments[0].filename 
      : (segments.length > 1 ? `${segments.length} files` : channelLogin);

    return new Promise<void>((resolve, reject) => {
      const job: RenderJob = {
        taskId,
        pipelineTaskId,
        channelLogin,
        folderPath,
        segments,
        autoCompositeOverride: options?.autoCompositeOverride,
        chatRenderOverrides: options?.chatRenderOverrides,
        syncOffsetOverride: options?.syncOffsetOverride,
        resolve,
        reject
      };

      renderQueue.push(job);

      const queuePaused = isProcessingQueuePaused();
      const blockedByCompositor = isCompositorBlockingChatRender();
      if (isRenderRunning || blockedByCompositor || queuePaused) {
        const queuePos = renderQueue.length;
        const queuedDetail = queuePaused
          ? `Paused in queue (Position #${queuePos})`
          : blockedByCompositor && !isRenderRunning
          ? `Waiting for GPU Compositor (Position #${queuePos})...`
          : `Queued for Chat Renderer (Position #${queuePos} in line)...`;
        const targetStatus = queuePaused ? "paused" : "running";
        addLog(
          queuePaused
            ? `[Render Queue] Chat render held for ${initialFileLabel} — processing queue is paused (Position #${queuePos}).`
            : blockedByCompositor && !isRenderRunning
            ? `[Render Queue] Chat render queued for ${initialFileLabel} — waiting for GPU Compositor to finish (Position #${queuePos}).`
            : `[Render Queue] Chat render queued for ${initialFileLabel} (Position #${queuePos} in queue).`
        );
        if (hasPipelineTask(pipelineTaskId)) {
          updatePipelineStage(
            pipelineTaskId,
            "chat_render",
            { status: targetStatus, detail: queuedDetail, percent: null },
            {
              status: targetStatus,
              actionRequired: false,
              canPause: null,
              pauseDisabledReason: null,
              actions: [{ label: "Cancel", value: "cancel_render" }],
              activeRenderTaskId: taskId,
            }
          );
        } else {
          updateTask(
            taskId,
            `Rendering Chat: ${initialFileLabel}`,
            queuedDetail,
            targetStatus,
            false,
            [{ label: "Cancel", value: "cancel_render" }]
          );
          if (state.activeTasks[taskId]) {
            state.activeTasks[taskId].channelLogin = channelLogin;
            state.activeTasks[taskId].folderPath = folderPath;
          }
        }
      } else {
        processNextRenderJob();
      }
    });
  }

  async function processNextRenderJob() {
    if (isRenderRunning || renderQueue.length === 0) return;

    if (isProcessingQueuePaused() || isCompositorBlockingChatRender()) {
      refreshQueuedRenderTaskStatuses();
      return;
    }

    const job = renderQueue.shift()!;
    isRenderRunning = true;

    if (cancelledRenderTaskIds.has(job.taskId) || state.activeTasks[job.taskId]?.cancelled) {
      addLog(`[Render Queue] Skipping cancelled chat render job ${job.taskId}.`);
      if (hasPipelineTask(job.pipelineTaskId)) {
        markPipelineRenderCancelled(job.pipelineTaskId);
      } else {
        removeTask(job.taskId);
      }
      job.resolve();
      isRenderRunning = false;
      notifyHeavyJobIdle();
      return;
    }

    let renderedSegments: { chatJsonFilename: string; renderedChatPath: string }[] = [];
    const willTryAutoComposite = isAutoCompositeEnabledForRender(
      job.channelLogin,
      job.folderPath,
      job.autoCompositeOverride
    );
    try {
      renderedSegments = await executeChatRenderMultiple(
        job.taskId,
        job.channelLogin,
        job.folderPath,
        job.segments,
        job.pipelineTaskId,
        willTryAutoComposite,
        job.chatRenderOverrides,
        job.syncOffsetOverride
      );
      job.resolve();
    } catch (err: any) {
      addLog(`[Render Queue] Chat render job ${job.taskId} failed: ${err.message}`);
      job.reject(err);
    } finally {
      // Release render lock BEFORE dispatching auto-composite so the newly queued GPU Compositor
      // job immediately sees chatIsBusy() === false, claims priority, and completes Segment A
      // before Segment B starts chat rendering.
      isRenderRunning = false;

      let anyCompositeQueued = false;
      if (renderedSegments.length > 0 && !cancelledRenderTaskIds.has(job.taskId)) {
        for (let segIdx = 0; segIdx < renderedSegments.length; segIdx++) {
          const seg = renderedSegments[segIdx];
          try {
            const queued = await dispatchAutoCompositeForRenderedSegment({
              channelLogin: job.channelLogin,
              folderPath: job.folderPath,
              chatJsonFilename: seg.chatJsonFilename,
              renderedChatPath: seg.renderedChatPath,
              autoCompositeOverride: job.autoCompositeOverride,
              pipelineTaskId: segIdx === 0 ? job.pipelineTaskId : undefined,
            });
            if (queued) anyCompositeQueued = true;
          } catch (compErr: any) {
            addLog(`[Auto-Composite] Failed to queue composite for ${seg.chatJsonFilename}: ${compErr?.message || compErr}`);
          }
        }
      }

      // If this render belonged to a unified pipeline card expecting auto-composite,
      // but composite was skipped (e.g. no paired video), cleanly finalize the card now.
      if (
        hasPipelineTask(job.pipelineTaskId) &&
        !cancelledRenderTaskIds.has(job.taskId) &&
        !anyCompositeQueued
      ) {
        const parentTask = state.activeTasks[job.pipelineTaskId];
        const chatStage = parentTask?.pipelineStages?.find((s) => s.key === "chat_render");
        if (
          parentTask &&
          parentTask.status === "running" &&
          !parentTask.activeCompositeTaskId &&
          chatStage?.status === "success"
        ) {
          const hasPairedVideo = renderedSegments.some((seg) => {
            const stem = seg.chatJsonFilename.replace(/\.json$/i, "");
            return (
              fs.existsSync(path.join(job.folderPath, `${stem}.mp4`)) ||
              fs.existsSync(path.join(job.folderPath, `${stem}.ts`))
            );
          });
          updatePipelineStage(
            job.pipelineTaskId,
            "chat_render",
            { status: "success" },
            {
              status: "success",
              actionRequired: false,
              activeRenderTaskId: null,
              removePendingStagesAfter: "chat_render",
              actions: [
                ...(hasPairedVideo ? [{ label: "Open Compositor", value: "open_compositor" }] : []),
                { label: "Open Folder", value: "open_folder" },
              ],
            }
          );
        }
      }

      refreshQueuedRenderTaskStatuses();
      notifyHeavyJobIdle();
    }
  }

  registerChatRenderCoordinator({
    isBusy: () => isRenderRunning,
    pump: () => {
      void processNextRenderJob();
    },
    getQueuedCount: () => renderQueue.length,
    refreshQueuedLabels: () => refreshQueuedRenderTaskStatuses(),
    resumePausedJobs: () => resumeAllPausedChatRenders(),
  });

  function formatRenderDurationShort(sec: number): string {
    if (!Number.isFinite(sec) || sec <= 0) return "0s";
    const s = Math.round(sec);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const rem = s % 60;
    if (h > 0) return `${h}h ${m}m ${rem}s`;
    if (m > 0) return `${m}m ${rem}s`;
    return `${rem}s`;
  }

  function formatRenderSizeShort(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
    const gb = bytes / (1024 * 1024 * 1024);
    if (gb >= 1) return `${gb.toFixed(2)} GB`;
    const mb = bytes / (1024 * 1024);
    if (mb >= 1) return `${mb.toFixed(0)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  }

  async function executeChatRenderMultiple(
    taskId: string,
    channelLogin: string,
    folderPath: string,
    segments: RenderSegmentInput[],
    pipelineTaskId?: string,
    willTryAutoComposite = false,
    chatRenderOverrides?: Partial<ChatRenderConfig>,
    syncOffsetOverride?: number | null
  ): Promise<{ chatJsonFilename: string; renderedChatPath: string }[]> {
    const initialFileLabel = segments.length === 1 && segments[0].filename ? segments[0].filename : (segments.length > 1 ? `${segments.length} files` : channelLogin);

    const pushRenderRunning = (
      titleLabel: string,
      detail: string,
      opts?: {
        status?: "running" | "paused";
        canPause?: boolean | null;
        pauseDisabledReason?: string | null;
        pauseTransition?: "pausing" | "resuming" | null;
        pausedAt?: number | null;
        explicitPercent?: number | null;
      }
    ) => {
      const targetStatus = opts?.status || "running";
      const pct = opts?.explicitPercent !== undefined ? opts.explicitPercent : parseRenderPercent(detail);
      if (hasPipelineTask(pipelineTaskId)) {
        updatePipelineStage(
          pipelineTaskId,
          "chat_render",
          { status: targetStatus, detail, percent: pct },
          {
            status: targetStatus,
            actionRequired: false,
            actions: [{ label: "Cancel", value: "cancel_render" }],
            activeRenderTaskId: taskId,
            ...(opts?.canPause !== undefined ? { canPause: opts.canPause } : {}),
            ...(opts?.pauseDisabledReason !== undefined ? { pauseDisabledReason: opts.pauseDisabledReason } : {}),
            ...(opts?.pauseTransition !== undefined ? { pauseTransition: opts.pauseTransition } : {}),
            ...(opts?.pausedAt !== undefined ? { pausedAt: opts.pausedAt } : {}),
          }
        );
      } else {
        updateTask(taskId, `Rendering Chat: ${titleLabel}`, detail, targetStatus, false, [{ label: "Cancel", value: "cancel_render" }]);
        if (state.activeTasks[taskId]) {
          state.activeTasks[taskId].channelLogin = channelLogin;
          state.activeTasks[taskId].folderPath = folderPath;
          if (opts?.canPause === null) delete state.activeTasks[taskId].canPause;
          else if (opts?.canPause !== undefined) state.activeTasks[taskId].canPause = opts.canPause;
          if (opts?.pauseDisabledReason === null) delete state.activeTasks[taskId].pauseDisabledReason;
          else if (opts?.pauseDisabledReason !== undefined) state.activeTasks[taskId].pauseDisabledReason = opts.pauseDisabledReason;
          if (opts?.pauseTransition === null) delete state.activeTasks[taskId].pauseTransition;
          else if (opts?.pauseTransition !== undefined) state.activeTasks[taskId].pauseTransition = opts.pauseTransition;
          if (opts?.pausedAt === null || targetStatus === "running") delete state.activeTasks[taskId].pausedAt;
          else if (opts?.pausedAt !== undefined) state.activeTasks[taskId].pausedAt = opts.pausedAt;
          emitTasksDelta(() => Object.values(state.activeTasks), true);
        }
      }
    };

    const pushRenderError = (titleLabel: string, detail: string) => {
      if (hasPipelineTask(pipelineTaskId)) {
        const parent = state.activeTasks[pipelineTaskId];
        if (parent?.pipelineStages?.some((s) => s.key === "composite" && s.status === "pending")) {
          updatePipelineStage(pipelineTaskId, "composite", {
            status: "skipped",
            detail: "Skipped",
            percent: null,
          });
        }
        updatePipelineStage(
          pipelineTaskId,
          "chat_render",
          { status: "error", detail, percent: null },
          {
            status: "error",
            actionRequired: true,
            activeRenderTaskId: null,
            canPause: null,
            pauseDisabledReason: null,
            pauseTransition: null,
            actions: [
              { label: "Retry Render", value: "render_chat" },
              { label: "Open Folder", value: "open_folder" },
            ],
          }
        );
      } else {
        updateTask(taskId, `Render Failed: ${titleLabel}`, detail, "error", true, [{ label: "Close", value: "dismiss" }]);
      }
    };

    pushRenderRunning(initialFileLabel, "Preparing chat data & renderer...");

    if (segments.length === 0) {
      addLog(`[Render] No segments provided for ${folderPath}`);
      pushRenderError(initialFileLabel, "Error: No segments");
      return [];
    }

    let files: string[] = [];
    try {
      const dirEntries = await fs.promises.readdir(folderPath, { withFileTypes: true });
      files = dirEntries.filter(e => e.isFile()).map(e => e.name);
    } catch (e) {}

    const isTaskCancelled = () => cancelledRenderTaskIds.has(taskId) || Boolean(state.activeTasks[taskId]?.cancelled);
    const batchStartWallMs = Date.now();
    let batchPausedTotalMs = 0;
    const completedRenderedSegments: { chatJsonFilename: string; renderedChatPath: string }[] = [];
    let totalRenderedBytes = 0;
    let lastRenderedDims = "";
    let lastRenderedCodec = "";
    let lastRenderedTargetSec = 0;
    let lastRenderedFps = 60;

    for (let i = 0; i < segments.length; i++) {
      if (isTaskCancelled()) break;
      
      const segment = segments[i];
      let chatFile = segment.filename;
      
      if (!chatFile) {
         chatFile = files.find(f => f.endsWith('.json') && !f.includes('_backup_') && (f.startsWith('chat_') || f.startsWith('vod_chat'))) || "";
      }
      
      if (!chatFile) {
        addLog(`[Render] No chat JSON found for segment ${i+1} in ${folderPath}`);
        continue;
      }

      const inputPath = path.join(folderPath, chatFile);
      // Ensure chat JSON is valid and repair any syntax errors before rendering
      await repairChatJsonFile(inputPath);

      const cr: Partial<ChatRenderConfig> = {
        ...(state.config.chatRender || {}),
        ...(chatRenderOverrides || {}),
      };
      const format = resolveRenderOutputFormat(cr);
      const rawCustomStem = segment.customOutputName
        ? path
            .basename(String(segment.customOutputName).trim())
            .replace(/\.[^.]+$/, "")
            .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
            .trim()
        : "";
      const outputFilename = rawCustomStem
        ? `${rawCustomStem}.${format}`
        : `rendered_${chatFile.replace(/\.json$/i, "")}.${format}`;
      const outputPath = path.join(folderPath, outputFilename);
      
      // Look for the corresponding video file to determine true media container duration
      const matchingBase = chatFile.replace('.json', '');
      const potentialVideoFiles = [
        path.join(folderPath, `${matchingBase}.mp4`),
        path.join(folderPath, `${matchingBase}.ts`)
      ];
      let probedVideoDuration = 0;
      for (const vFile of potentialVideoFiles) {
        if (fs.existsSync(vFile)) {
          probedVideoDuration = await getVideoDurationSeconds(vFile, state.config.tdPath);
          if (probedVideoDuration > 0) break;
        }
      }

      let renderInputPath = inputPath;
      let tempPath = "";

      // Determine stream codec / container type to select correct sync offset:
      // HEVC / 1440p (Enhanced Broadcasting / CMAF fMP4) vs Standard H.264 (1080p / MPEG-TS)
      const isVodChatTarget = /vod_chat|vod_backfill|vod_broadcast/i.test(chatFile);
      const manifestHevc = isSessionHevcOrFmp4FromManifest(folderPath, isVodChatTarget);
      let isHevcStream = manifestHevc === true;

      if (manifestHevc === null) {
        // Fallback heuristics for historical folders created prior to session_manifest.json
        const matchingSession = Object.values(state.activeDownloadSessions).find(
          (s: any) => s.folderPath && path.resolve(s.folderPath) === path.resolve(folderPath)
        );
        if (matchingSession?.isFmp4) {
          isHevcStream = true;
        }

        const taskObj = state.activeTasks[taskId];
        if (taskObj?.isFmp4) {
          isHevcStream = true;
        }

        const targetInitName = isVodChatTarget ? 'vod_init.mp4' : 'init.mp4';
        if (!isHevcStream && fs.existsSync(path.join(folderPath, targetInitName))) {
          try {
            const st = await fs.promises.stat(path.join(folderPath, targetInitName));
            if (st.size > 100) isHevcStream = true;
          } catch (_) {}
        }

        if (!isHevcStream) {
          try {
            const filesInDir = await fs.promises.readdir(folderPath);
            const firstSeg = filesInDir.find(f => (f.startsWith('seq_') || f.startsWith('vod_seq_')) && (f.endsWith('.ts') || f.endsWith('.mp4')));
            if (firstSeg) {
              const segBuf = Buffer.alloc(4096);
              const fd = await fs.promises.open(path.join(folderPath, firstSeg), 'r');
              try {
                const { bytesRead } = await fd.read(segBuf, 0, 4096, 0);
                if (bytesRead > 0) {
                  if (segBuf[0] !== 0x47) {
                    isHevcStream = true;
                  } else {
                    const raw = segBuf.slice(0, bytesRead).toString('binary');
                    if (raw.includes('moof') || raw.includes('styp') || raw.includes('ftyp')) {
                      isHevcStream = true;
                    }
                  }
                }
              } finally {
                await fd.close().catch(() => {});
              }
            }
          } catch (_) {}
        }

        if (!isHevcStream) {
          for (const vFile of potentialVideoFiles) {
            if (fs.existsSync(vFile)) {
              const isHevc = await checkVideoIsHevc(vFile, state.config.tdPath);
              if (isHevc) {
                isHevcStream = true;
                break;
              }
            }
          }
        }
      }

      // Select sync offset based on manual override or detected broadcast codec
      const hasSyncOverride =
        syncOffsetOverride !== undefined &&
        syncOffsetOverride !== null &&
        Number.isFinite(Number(syncOffsetOverride));
      const syncOffset = hasSyncOverride
        ? Number(syncOffsetOverride)
        : getEffectiveRenderSyncOffsetSec(isHevcStream);
      const exactRenderEndSec = probedVideoDuration > 0 ? parseFloat(probedVideoDuration.toFixed(3)) : 0;

      addLog(`[Render] Detected stream format for ${chatFile}: ${isHevcStream ? 'HEVC / 1440p (Enhanced)' : 'Standard H.264 (1080p)'}${manifestHevc !== null ? ' [manifest]' : ''}. Using sync offset: ${syncOffset}s${hasSyncOverride ? ' [manual override]' : ''}.`);

      // Inspect raw input chat file before syncOffset / drift scaling to detect VOD chat messages for Smart Dispersion
      let containsVodChat = /vod_chat|vod_backfill|vod_broadcast/i.test(chatFile);
      let parsedInputChatData: any = null;
      try {
        const chatDataRaw = await fs.promises.readFile(inputPath, 'utf8');
        try {
          parsedInputChatData = JSON.parse(chatDataRaw);
        } catch (jsonErr) {
          await repairChatJsonFile(inputPath);
          const repairedRaw = await fs.promises.readFile(inputPath, 'utf8');
          parsedInputChatData = JSON.parse(repairedRaw);
        }
        if (parsedInputChatData) {
          containsVodChat = hasVodChatMessages(chatFile, parsedInputChatData);
        }
      } catch (e: any) {
        addLog(`[Render] Warning reading chat data for pre-inspection: ${e.message}`);
      }

      const needsVideoEndSync =
        exactRenderEndSec > 0 &&
        (!parsedInputChatData?.video ||
          Math.abs(Number(parsedInputChatData.video.end || 0) - exactRenderEndSec) > 0.05 ||
          Math.abs(Number(parsedInputChatData.video.length || 0) - exactRenderEndSec) > 0.05);

      if (syncOffset !== 0 || needsVideoEndSync) {
        try {
          const chatData = parsedInputChatData
            ? JSON.parse(JSON.stringify(parsedInputChatData))
            : JSON.parse(await fs.promises.readFile(inputPath, 'utf8'));

          if (syncOffset !== 0) {
            if (chatData && chatData.comments && Array.isArray(chatData.comments)) {
              chatData.comments = applySyncOffsetToComments(
                chatData.comments,
                syncOffset,
                state.config.preStreamChatMaxMessages ?? 45
              );
            }
            if (chatData) {
              chatData.events = applySyncOffsetToEvents(
                Array.isArray(chatData.events) ? chatData.events : [],
                syncOffset
              );
            }
          }
          if (exactRenderEndSec > 0 && chatData) {
            if (!chatData.video || typeof chatData.video !== "object") {
              chatData.video = { start: 0, end: exactRenderEndSec, length: exactRenderEndSec };
            } else {
              chatData.video.end = exactRenderEndSec;
              chatData.video.length = exactRenderEndSec;
            }
          }
          const normalizedTemp = normalizeTwitchDownloaderSchema(chatData);
          tempPath = path.join(folderPath, `temp_render_${Date.now()}_${Math.random().toString(36).substring(7)}.json`);
          await fs.promises.writeFile(tempPath, JSON.stringify(normalizedTemp), 'utf8');
          renderInputPath = tempPath;
          if (syncOffset !== 0) {
            addLog(
              `[Render] Applied ${isHevcStream ? 'HEVC (-7.5s default)' : 'H.264 (-2.5s default)'} syncOffset of ${syncOffset}s to chat data (${chatData?.comments?.length || 0} comments, ${chatData?.events?.length || 0} broadcast events).`
            );
          }
        } catch(e: any) {
          addLog(`[Render] Failed to prepare temp render JSON: ${e.message}`);
        }
      }

      // Intelligent Clock Drift Compensation (prefers slice-time PDT piecewise mapping; falls back to segments.jsonl / chatSpan on legacy recordings)
      const enableDriftCompensation = cr.autoCompensateClockDrift ?? true;
      if (enableDriftCompensation && probedVideoDuration >= 1800) {
        try {
          const rawChat = await fs.promises.readFile(renderInputPath, 'utf8');
          const chatObj = safeParseChatData(
            rawChat,
            renderInputPath === tempPath ? undefined : inputPath
          );
          if (chatObj?.clockDrift?.applied === true) {
            addLog(
              `[Render Drift] Slice already clock-drift compensated at compile time (${chatObj.clockDrift.mode}, ${chatObj.clockDrift.ppm} PPM, ${chatObj.clockDrift.totalDriftSec}s) — skipping render-time rescale.`
            );
          } else if (chatObj && Array.isArray(chatObj.comments) && chatObj.comments.length > 0) {
            let driftScale: number | null = null;
            let driftLogDetail = "";

            // 1. Primary fallback for legacy recordings: measure real wall-clock-vs-PTS rate from folder's segments.jsonl
            const segDrift = estimateFolderRenderDriftFromSegments(folderPath, probedVideoDuration);
            if (segDrift) {
              driftScale = segDrift.driftScale;
              driftLogDetail = `${segDrift.ppm.toFixed(0)} PPM via segments.jsonl (${segDrift.mode}, est. ${segDrift.estimatedDriftSec > 0 ? "-" : "+"}${Math.abs(segDrift.estimatedDriftSec).toFixed(2)}s across ${probedVideoDuration.toFixed(1)}s video, measured on ${segDrift.measuredRunDurationSec.toFixed(0)}s contiguous run)`;
            } else if (probedVideoDuration > 3600) {
              // 2. Secondary fallback when no segments.jsonl exists: compare un-probed chatSpan vs probedVideoDuration
              const maxCommentOffset = Math.max(...chatObj.comments.map((c: any) => c.content_offset_seconds || 0));
              const chatSpan = Math.max(chatObj.video?.length || 0, maxCommentOffset);
              const deltaSec = Math.abs(chatSpan - probedVideoDuration);
              const ppm = chatSpan > 0 ? (deltaSec / chatSpan) * 1e6 : 0;

              if (chatSpan > 3600 && ppm >= 15 && ppm <= 1000 && deltaSec >= 0.5 && deltaSec <= 120) {
                driftScale = probedVideoDuration / chatSpan;
                driftLogDetail = `${ppm.toFixed(0)} PPM via chat span (${chatSpan.toFixed(1)}s chat -> ${probedVideoDuration.toFixed(1)}s video)`;
              }
            }

            if (driftScale !== null && Number.isFinite(driftScale) && driftScale > 0) {
              for (const c of chatObj.comments) {
                if (c.content_offset_seconds !== undefined && c.content_offset_seconds > 0 && !isFrameZeroSeededComment(c)) {
                  c.content_offset_seconds = parseFloat((c.content_offset_seconds * driftScale).toFixed(3));
                }
              }
              if (Array.isArray(chatObj.events)) {
                for (const evt of chatObj.events) {
                  if (evt && !evt.carried_over && evt.content_offset_seconds !== undefined && evt.content_offset_seconds > 0) {
                    evt.content_offset_seconds = parseFloat((evt.content_offset_seconds * driftScale).toFixed(3));
                  }
                }
              }
              if (chatObj.video) {
                const targetEnd = exactRenderEndSec > 0 ? exactRenderEndSec : probedVideoDuration;
                chatObj.video.end = targetEnd;
                chatObj.video.length = targetEnd;
              }
              if (!tempPath) {
                tempPath = path.join(folderPath, `temp_render_${Date.now()}_${Math.random().toString(36).substring(7)}.json`);
              }
              await fs.promises.writeFile(tempPath, JSON.stringify(chatObj), 'utf8');
              renderInputPath = tempPath;
              addLog(`[Render Drift] Applied clock drift compensation (factor: ${driftScale.toFixed(6)}, ${driftLogDetail}).`);
            }
          }
        } catch (driftErr: any) {
          addLog(`[Render Drift Warning] Could not apply drift compensation: ${driftErr.message}`);
        }
      }

      const segPrefix = segments.length > 1 ? `[${i + 1}/${segments.length}] · ` : "";
      pushRenderRunning(chatFile, `${segPrefix}Preparing chat assets & renderer...`);

      // Pre-flight check & sanitize the JSON file that ChatRenderCLI / TwitchDownloaderCLI will actually read
      await sanitizeChatJsonForRendering(renderInputPath);

      const tdPath = resolveTdPath(state.config.tdPath);
      const tdDir = path.dirname(tdPath);

      const actualFfmpegPath = await ensureFfmpeg(tdPath, (msg) => {
        pushRenderRunning(chatFile, `${segPrefix}${msg}`);
      });

      const explicitTrimStart =
        segment.trimStartSec !== undefined &&
        segment.trimStartSec !== null &&
        Number.isFinite(Number(segment.trimStartSec)) &&
        Number(segment.trimStartSec) > 0
          ? Number(segment.trimStartSec)
          : null;
      const explicitTrimEnd =
        segment.trimEndSec !== undefined &&
        segment.trimEndSec !== null &&
        Number.isFinite(Number(segment.trimEndSec)) &&
        Number(segment.trimEndSec) > 0
          ? Number(segment.trimEndSec)
          : null;
      const effectiveEndSec =
        explicitTrimEnd !== null
          ? explicitTrimEnd
          : exactRenderEndSec > 0
          ? exactRenderEndSec
          : null;

      if (explicitTrimStart !== null || explicitTrimEnd !== null) {
        addLog(
          `[Render] Applying trim window for ${chatFile}: start=${explicitTrimStart ?? 0}s, end=${effectiveEndSec ?? "auto"}s.`
        );
      } else if (exactRenderEndSec > 0) {
        addLog(`[Render] Bound chat render ending to exact VOD duration ${exactRenderEndSec}s.`);
      }

      const builtCli = buildChatRenderCliArgs({
        subcommand: "chatrender",
        inputPath: renderInputPath,
        outputPath,
        width: segment.width,
        height: segment.height,
        config: cr,
        ffmpegPath: actualFfmpegPath,
        containsVodChat,
        isDebugLogLevel: getLogVerbosity() === "debug",
        channelLogin,
        streamerName: parsedInputChatData?.streamer?.name,
        monitoredChannels: state.config.channels,
        trimStartSec: explicitTrimStart,
        trimEndSec: effectiveEndSec,
      });

      if (builtCli.dispersionMode === "smart") {
        addLog(
          `[Render] Smart Dispersion: ${builtCli.shouldUseDispersion ? "ENABLED (detected VOD chat messages)" : "DISABLED (pure live sub-second chat)"} for ${chatFile}.`
        );
      }

      const segWidth = builtCli.width;
      const segHeight = builtCli.height;
      const baseArgs = builtCli.baseArgs;
      const extendedArgs = builtCli.extendedArgs;

      // Resolve expected video duration and framerate for live FPS, speed (x), and ETA telemetry
      const renderFramerate = Math.max(1, Math.min(240, Number(cr.framerate) || 60));
      const renderCodecLabel = String(cr.codec || (format === "webm" ? "vp9" : "h264")).toLowerCase();
      let targetRenderDurationSec =
        effectiveEndSec !== null && effectiveEndSec > 0
          ? Math.max(1, effectiveEndSec - (explicitTrimStart || 0))
          : probedVideoDuration > 0
          ? probedVideoDuration
          : exactRenderEndSec;
      if (targetRenderDurationSec <= 0 && parsedInputChatData) {
        const videoLen = Number(parsedInputChatData?.video?.length || parsedInputChatData?.video?.end || 0);
        if (Number.isFinite(videoLen) && videoLen > 0) {
          targetRenderDurationSec = Math.max(1, videoLen - (explicitTrimStart || 0));
        } else if (Array.isArray(parsedInputChatData.comments) && parsedInputChatData.comments.length > 0) {
          const lastC = parsedInputChatData.comments[parsedInputChatData.comments.length - 1];
          const off = Number(lastC?.content_offset_seconds || 0);
          if (Number.isFinite(off) && off > 0) targetRenderDurationSec = Math.max(1, off - (explicitTrimStart || 0));
        }
      }
      lastRenderedDims = `${segWidth}×${segHeight}`;
      lastRenderedCodec = renderCodecLabel;
      lastRenderedTargetSec = targetRenderDurationSec;
      lastRenderedFps = renderFramerate;

      let success = false;
      let renderAttempt = 1;
      let stripExtendedFlags = false;
      let disableProgressFormatFlag = false;
      let disableIpcControlFlag = false;
      const cliSupportsIpc = await probeCliIpcControlSupport(tdPath);

      const parseFfmpegTimeSec = (raw: string): number => {
        const m = raw.trim().match(/^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/);
        if (!m) return 0;
        return parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseFloat(m[3]);
      };

      const parseFfmpegSizeBytes = (valStr: string, unit: string): number => {
        const n = parseFloat(valStr);
        if (!Number.isFinite(n) || n <= 0) return 0;
        const u = unit.toLowerCase();
        if (u === "kib" || u === "kb" || u === "k") return Math.round(n * 1024);
        if (u === "mib" || u === "mb" || u === "m") return Math.round(n * 1024 * 1024);
        if (u === "gib" || u === "gb" || u === "g") return Math.round(n * 1024 * 1024 * 1024);
        return Math.round(n);
      };

      while (renderAttempt <= 3 && !success && !isTaskCancelled()) {
        const useIpcControl = cliSupportsIpc && !stripExtendedFlags && !disableIpcControlFlag;
        const currentArgs = stripExtendedFlags
          ? [...baseArgs]
          : [
              ...baseArgs,
              ...extendedArgs,
              ...(!disableProgressFormatFlag ? ["--progress-format", "ffmpeg"] : []),
              ...(useIpcControl ? ["--ipc-control"] : []),
            ];
        addLog(`[Render] Starting ${path.basename(tdPath)} for ${chatFile} (Attempt ${renderAttempt}/3)...`);
        addLog(`[Render CLI Command] ${tdPath} ${currentArgs.join(" ")}`);

        success = await new Promise((resolveRender) => {
          if (isTaskCancelled()) {
            resolveRender(false);
            return;
          }
          try {
             fs.writeFileSync(outputPath, ""); // Create placeholder to prevent duplicate renders
          } catch(e) {}
          
          const child = spawn(tdPath, currentArgs, {
            cwd: tdDir,
            stdio: ["pipe", "pipe", "pipe"],
          });
          state.activeProcesses[taskId] = child;
          let fullRenderOutput = "";
          let killedForRetry = false;
          let stdoutLineBuf = "";
          let stderrLineBuf = "";

          // Live render telemetry state (matches Compositor card format: % · fps · speed · Elapsed · ETA · size)
          const processStartWallMs = Date.now();
          let renderPhaseStartMs = 0;
          let processPausedTotalMs = 0;
          let pausedStartedAtMs = 0;
          let lastActiveDetail = "Starting chat renderer...";
          let lastActivePct: number | null = null;
          let lastUiUpdateMs = 0;
          let lastSizeCheckMs = 0;
          let currentSizeBytes = 0;
          let lastFfmpegStatsAtMs = 0;
          let lastKnownStatusPct: number | null = null;
          let directFps = 0;
          let directFpsAtMs = 0;
          let directSpeed = "";
          let directSpeedAtMs = 0;
          const progressSamples: Array<{ t: number; pct: number }> = [];
          let pendingIpcTimer: NodeJS.Timeout | null = null;

          const getCurrentPausedMs = (nowMs = Date.now()): number =>
            processPausedTotalMs + (pausedStartedAtMs > 0 ? Math.max(0, nowMs - pausedStartedAtMs) : 0);

          const sendIpcLine = (cmd: string): boolean => {
            try {
              if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return false;
              child.stdin.write(`${cmd}\n`);
              return true;
            } catch {
              return false;
            }
          };

          const controller: ActiveRenderController = {
            renderTaskId: taskId,
            pipelineTaskId,
            child,
            ipcSupported: useIpcControl,
            ipcReady: false,
            state: "running",
            requestPause: async () => {
              if (!controller.ipcSupported) {
                return { ok: false, error: "ChatRenderCLI does not support --ipc-control" };
              }
              if (controller.state === "paused" || controller.state === "pausing") {
                return { ok: true };
              }
              if (!sendIpcLine("PAUSE")) {
                return { ok: false, error: "Unable to send PAUSE command to ChatRenderCLI stdin" };
              }
              controller.state = "pausing";
              addLog(`[Render IPC] Sent PAUSE to ${path.basename(tdPath)} for ${chatFile}.`);
              pushRenderRunning(chatFile, lastActiveDetail, {
                status: "running",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: "pausing",
                explicitPercent: lastActivePct,
              });
              if (pendingIpcTimer) clearTimeout(pendingIpcTimer);
              pendingIpcTimer = setTimeout(() => {
                if (controller.state === "pausing") {
                  addLog(`[Render IPC] Timed out waiting for PAUSED acknowledgement from ${path.basename(tdPath)}. Reverting to running.`);
                  controller.state = "running";
                  pushRenderRunning(chatFile, lastActiveDetail, {
                    status: "running",
                    canPause: true,
                    pauseDisabledReason: null,
                    pauseTransition: null,
                    explicitPercent: lastActivePct,
                  });
                }
              }, 12_000);
              return { ok: true };
            },
            requestResume: async () => {
              if (controller.state === "running" || controller.state === "resuming") {
                return { ok: true };
              }
              if (!sendIpcLine("RESUME")) {
                return { ok: false, error: "Unable to send RESUME command to ChatRenderCLI stdin" };
              }
              controller.state = "resuming";
              addLog(`[Render IPC] Sent RESUME to ${path.basename(tdPath)} for ${chatFile}.`);
              pushRenderRunning(chatFile, lastActiveDetail, {
                status: "paused",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: "resuming",
                explicitPercent: lastActivePct,
              });
              if (pendingIpcTimer) clearTimeout(pendingIpcTimer);
              pendingIpcTimer = setTimeout(() => {
                if (controller.state === "resuming") {
                  if (pausedStartedAtMs > 0) {
                    processPausedTotalMs += Math.max(0, Date.now() - pausedStartedAtMs);
                    pausedStartedAtMs = 0;
                  }
                  controller.state = "running";
                  progressSamples.length = 0;
                  pushRenderRunning(chatFile, lastActiveDetail, {
                    status: "running",
                    canPause: true,
                    pauseDisabledReason: null,
                    pauseTransition: null,
                    pausedAt: null,
                    explicitPercent: lastActivePct,
                  });
                  refreshPowerGuard();
                }
              }, 10_000);
              return { ok: true };
            },
            requestCancel: () => {
              if (pendingIpcTimer) {
                clearTimeout(pendingIpcTimer);
                pendingIpcTimer = null;
              }
              if (controller.ipcSupported) {
                sendIpcLine("CANCEL");
              }
            },
          };
          activeRenderControllers.set(taskId, controller);

          pushRenderRunning(chatFile, lastActiveDetail, {
            status: "running",
            canPause: useIpcControl,
            pauseDisabledReason: useIpcControl
              ? null
              : "Requires ChatRenderCLI --ipc-control support (Pause Queue still works)",
            pauseTransition: null,
            pausedAt: null,
          });

          const buildPrefixParts = (): string[] => {
            const prefixParts: string[] = [];
            if (segments.length > 1) prefixParts.push(`[${i + 1}/${segments.length}]`);
            if (renderAttempt > 1) prefixParts.push(`Retry ${renderAttempt}`);
            return prefixParts;
          };

          const readOutputSizeThrottled = (now: number): number => {
            if (now - lastSizeCheckMs >= 1000) {
              lastSizeCheckMs = now;
              try {
                if (fs.existsSync(outputPath)) {
                  const sz = fs.statSync(outputPath).size;
                  if (sz > 0) currentSizeBytes = sz;
                }
              } catch {}
            }
            return currentSizeBytes;
          };

          const formatFfmpegStatsProgress = (line: string): string | null => {
            const timeMatch = line.match(/\btime=\s*(\d+:\d{2}:\d{2}(?:\.\d+)?)/i);
            const fpsMatch = line.match(/\bfps=\s*(\d+(?:\.\d+)?)/i);
            const speedMatch = line.match(/\bspeed=\s*(\d+(?:\.\d+)?)x/i);
            const sizeMatch = line.match(/\bsize=\s*(\d+(?:\.\d+)?)\s*(KiB|kB|KB|MiB|MB|GiB|GB|B)\b/i);

            if (!timeMatch && !fpsMatch && !speedMatch) return null;

            const outTimeSec = timeMatch ? parseFfmpegTimeSec(timeMatch[1]) : 0;
            const fpsVal = fpsMatch ? Math.round(parseFloat(fpsMatch[1])) : 0;
            const speedNum = speedMatch ? parseFloat(speedMatch[1]) : 0;
            const parsedSizeBytes = sizeMatch ? parseFfmpegSizeBytes(sizeMatch[1], sizeMatch[2]) : 0;

            if (fpsVal > 0) {
              directFps = fpsVal;
              directFpsAtMs = Date.now();
            }
            if (Number.isFinite(speedNum) && speedNum > 0) {
              directSpeed = `${speedNum.toFixed(1)}x`;
              directSpeedAtMs = Date.now();
            }
            if (parsedSizeBytes > 0) {
              currentSizeBytes = parsedSizeBytes;
            }

            let pct: number | null = null;
            if (targetRenderDurationSec > 0 && outTimeSec > 0) {
              pct = Math.min(99.9, Math.max(0, (outTimeSec / targetRenderDurationSec) * 100));
            } else if (lastKnownStatusPct !== null) {
              pct = lastKnownStatusPct;
            }

            const etaSec =
              targetRenderDurationSec > 0 && Number.isFinite(speedNum) && speedNum > 0.05
                ? Math.max(0, (targetRenderDurationSec - outTimeSec) / speedNum)
                : 0;

            const nowMs = Date.now();
            const elapsedSec = Math.max(0, (nowMs - processStartWallMs - getCurrentPausedMs(nowMs)) / 1000);
            const parts: string[] = [...buildPrefixParts()];
            if (pct !== null) parts.push(`${pct.toFixed(1)}%`);
            if (fpsVal > 0) parts.push(`${fpsVal} fps`);
            if (Number.isFinite(speedNum) && speedNum > 0.05) parts.push(`${speedNum.toFixed(1)}x`);
            if (elapsedSec >= 1) parts.push(`Elapsed ${formatRenderDurationShort(elapsedSec)}`);
            if (etaSec >= 1) parts.push(`ETA ${formatRenderDurationShort(etaSec)}`);
            if (currentSizeBytes > 0) parts.push(formatRenderSizeShort(currentSizeBytes));
            return parts.length > 0 ? parts.join(" · ") : null;
          };

          const formatRenderStatusProgress = (rawStatus: string): string => {
            const now = Date.now();
            const prefixParts = buildPrefixParts();

            const pctMatch = rawStatus.match(/(\d+(?:\.\d+)?)\s*%/);
            const pct = pctMatch ? Math.min(99.9, Math.max(0, parseFloat(pctMatch[1]))) : null;
            const isMainRenderPhase = /^rendering\b/i.test(rawStatus.trim());
            if (isMainRenderPhase && pct !== null) {
              lastKnownStatusPct = pct;
            }

            if (isMainRenderPhase && pct !== null) {
              if (renderPhaseStartMs === 0) {
                renderPhaseStartMs = now;
              }
              const lastSample = progressSamples[progressSamples.length - 1];
              if (!lastSample || pct !== lastSample.pct || now - lastSample.t >= 2000) {
                progressSamples.push({ t: now, pct });
                while (progressSamples.length > 2 && now - progressSamples[0].t > 30000) {
                  progressSamples.shift();
                }
              }

              const totalElapsedSec = Math.max(0.1, (now - renderPhaseStartMs - getCurrentPausedMs(now)) / 1000);
              let pctPerSec = 0;
              if (progressSamples.length >= 2) {
                const oldest = progressSamples[0];
                const dt = (now - oldest.t) / 1000;
                const dp = pct - oldest.pct;
                if (dt >= 2 && dp > 0.05) {
                  pctPerSec = dp / dt;
                }
              }
              if (pctPerSec <= 0 && totalElapsedSec >= 1.5 && pct > 0.1) {
                pctPerSec = pct / totalElapsedSec;
              }

              const useDirectSpeed = directSpeed && now - directSpeedAtMs < 6000;
              const useDirectFps = directFps > 0 && now - directFpsAtMs < 6000;

              let speedNum = 0;
              if (useDirectSpeed) {
                const parsed = parseFloat(directSpeed.replace(/x$/i, ""));
                if (Number.isFinite(parsed) && parsed > 0) speedNum = parsed;
              } else if (pctPerSec > 0 && targetRenderDurationSec > 0) {
                speedNum = (pctPerSec / 100) * targetRenderDurationSec;
              }

              const estFps = useDirectFps
                ? directFps
                : speedNum > 0
                ? Math.round(speedNum * renderFramerate)
                : 0;

              const etaSec =
                pctPerSec > 0 && pct < 100
                  ? Math.max(0, (100 - pct) / pctPerSec)
                  : 0;

              const sizeBytes = readOutputSizeThrottled(now);
              const elapsedSec = Math.max(0, (now - processStartWallMs - getCurrentPausedMs(now)) / 1000);

              const parts: string[] = [...prefixParts];
              parts.push(`${pct.toFixed(1)}%`);
              if (estFps > 0) parts.push(`${estFps} fps`);
              if (speedNum > 0.05) parts.push(`${speedNum.toFixed(1)}x`);
              if (elapsedSec >= 1) parts.push(`Elapsed ${formatRenderDurationShort(elapsedSec)}`);
              if (etaSec >= 1) parts.push(`ETA ${formatRenderDurationShort(etaSec)}`);
              if (sizeBytes > 0) parts.push(formatRenderSizeShort(sizeBytes));
              return parts.join(" · ");
            }

            // Non-rendering phases (e.g. Fetching Emotes, Combining Video Parts, Finalizing)
            const cleanedPhase = rawStatus
              .replace(/\s*\d+(?:\.\d+)?\s*%\s*$/, "")
              .replace(/\s+/g, " ")
              .trim();
            const elapsedSec = Math.max(0, (now - processStartWallMs - getCurrentPausedMs(now)) / 1000);
            const parts: string[] = [...prefixParts];
            if (cleanedPhase) parts.push(cleanedPhase);
            if (pct !== null) parts.push(`${pct.toFixed(1)}%`);
            if (elapsedSec >= 1) parts.push(`Elapsed ${formatRenderDurationShort(elapsedSec)}`);
            return parts.join(" · ") || rawStatus;
          };

          // Pause-aware 45-minute active execution timeout per render attempt
          const RENDER_TIMEOUT_MS = 45 * 60 * 1000;
          let activeRuntimeMs = 0;
          let lastRuntimeTickMs = Date.now();
          let isTimedOut = false;
          let childClosed = false;
          const closeWaiters: Array<() => void> = [];
          const markChildClosed = () => {
            if (childClosed) return;
            childClosed = true;
            while (closeWaiters.length > 0) {
              const fn = closeWaiters.shift();
              try { fn?.(); } catch {}
            }
          };
          const waitForChildClose = (maxWaitMs: number): Promise<boolean> => {
            if (childClosed || child.exitCode !== null) {
              markChildClosed();
              return Promise.resolve(true);
            }
            return new Promise<boolean>((resolveWait) => {
              let settled = false;
              const onClosed = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolveWait(true);
              };
              const timer = setTimeout(() => {
                if (settled) return;
                settled = true;
                const idx = closeWaiters.indexOf(onClosed);
                if (idx >= 0) closeWaiters.splice(idx, 1);
                resolveWait(childClosed || child.exitCode !== null);
              }, maxWaitMs);
              closeWaiters.push(onClosed);
            });
          };
          const terminateChildTreeAndWait = async (): Promise<void> => {
            const pid = child.pid;
            if (controller.ipcSupported && !childClosed) {
              // Send CANCEL first without SIGTERM so ChatRenderCLI can cleanly stop its own child FFmpeg workers.
              sendIpcLine("CANCEL");
              await waitForChildClose(3000);
            }
            if (!childClosed && pid) {
              await forceKillProcessTree(pid);
              await waitForChildClose(3000);
            } else if (!childClosed) {
              try { child.kill('SIGKILL'); } catch {}
              await waitForChildClose(1500);
            }
          };
          const timeoutWatchdog = setInterval(() => {
            const now = Date.now();
            const delta = Math.max(0, now - lastRuntimeTickMs);
            lastRuntimeTickMs = now;
            if (controller.state === "paused") return;
            activeRuntimeMs += delta;
            if (activeRuntimeMs >= RENDER_TIMEOUT_MS) {
              clearInterval(timeoutWatchdog);
              isTimedOut = true;
              addLog(`[Render Timeout] Chat renderer exceeded 45m active timeout on ${chatFile} (attempt ${renderAttempt}). Terminating full process tree before retry...`);
              delete state.activeProcesses[taskId];
              activeRenderControllers.delete(taskId);
              void terminateChildTreeAndWait()
                .catch(() => {})
                .finally(() => {
                  resolveRender(false);
                });
            }
          }, 5000);

          const handleCtrlLine = (ctrlBody: string) => {
            if (ctrlBody.startsWith("READY")) {
              controller.ipcReady = true;
              addLog(`[Render IPC] ${path.basename(tdPath)} acknowledged cooperative pause/resume (${ctrlBody}).`, "debug");
              return;
            }
            if (ctrlBody.startsWith("STATE PAUSING")) {
              controller.state = "pausing";
              const reasonMatch = ctrlBody.match(/reason=([^\s]+)/i);
              const reasonLabel = reasonMatch ? reasonMatch[1].replace(/_/g, " ") : "safe boundary";
              pushRenderRunning(chatFile, `Pausing after ${reasonLabel}...`, {
                status: "running",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: "pausing",
                explicitPercent: lastActivePct,
              });
              return;
            }
            if (ctrlBody.startsWith("STATE PAUSED")) {
              if (pendingIpcTimer) {
                clearTimeout(pendingIpcTimer);
                pendingIpcTimer = null;
              }
              controller.state = "paused";
              const now = Date.now();
              if (pausedStartedAtMs === 0) pausedStartedAtMs = now;
              const pausedSummary =
                lastActivePct !== null
                  ? `Paused at ${lastActivePct.toFixed(1)}% · CPU idle`
                  : "Paused · CPU idle";
              addLog(`[Render IPC] Chat render PAUSED cleanly for ${chatFile} (${ctrlBody}).`);
              pushRenderRunning(chatFile, pausedSummary, {
                status: "paused",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: null,
                pausedAt: now,
                explicitPercent: lastActivePct,
              });
              refreshPowerGuard();
              return;
            }
            if (ctrlBody.startsWith("STATE RUNNING")) {
              if (pendingIpcTimer) {
                clearTimeout(pendingIpcTimer);
                pendingIpcTimer = null;
              }
              const now = Date.now();
              if (pausedStartedAtMs > 0) {
                processPausedTotalMs += Math.max(0, now - pausedStartedAtMs);
                pausedStartedAtMs = 0;
              }
              controller.state = "running";
              lastRuntimeTickMs = now;
              progressSamples.length = 0;
              addLog(`[Render IPC] Chat render RESUMED for ${chatFile}.`);
              pushRenderRunning(chatFile, lastActiveDetail, {
                status: "running",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: null,
                pausedAt: null,
                explicitPercent: lastActivePct,
              });
              refreshPowerGuard();
              return;
            }
            if (ctrlBody.startsWith("ERROR")) {
              if (pendingIpcTimer) {
                clearTimeout(pendingIpcTimer);
                pendingIpcTimer = null;
              }
              const errMsg = ctrlBody.slice("ERROR".length).trim() || "Unknown IPC error";
              addLog(`[Render IPC] Warning from ${path.basename(tdPath)}: ${errMsg}`);
              const wasPaused = pausedStartedAtMs > 0;
              controller.state = wasPaused ? "paused" : "running";
              pushRenderRunning(chatFile, lastActiveDetail, {
                status: wasPaused ? "paused" : "running",
                canPause: true,
                pauseDisabledReason: null,
                pauseTransition: null,
                explicitPercent: lastActivePct,
              });
            }
          };

          const handleStdoutLine = (rawLine: string) => {
            const trimmed = rawLine.trim();
            if (!trimmed) return;

            if (trimmed.startsWith("[CTRL] ")) {
              handleCtrlLine(trimmed.slice("[CTRL] ".length).trim());
              return;
            }

            if (controller.state === "paused") return;

            // Opportunistically capture live FFmpeg fps / speed if CLI logs them on stdout
            const fpsMatch = trimmed.match(/\bfps=\s*(\d+(?:\.\d+)?)/i);
            if (fpsMatch) {
              const f = parseFloat(fpsMatch[1]);
              if (Number.isFinite(f) && f > 0) {
                directFps = Math.round(f);
                directFpsAtMs = Date.now();
              }
            }
            const speedMatch = trimmed.match(/\bspeed=\s*(\d+(?:\.\d+)?x)/i);
            if (speedMatch) {
              directSpeed = speedMatch[1];
              directSpeedAtMs = Date.now();
            }

            const statusMatch = trimmed.match(/\[STATUS\] - (.*)/);
            if (statusMatch) {
              const now = Date.now();
              const isMainRender = /^rendering\b/i.test(statusMatch[1].trim());
              // While live aggregated FFmpeg stderr stats are actively flowing, let stderr drive the
              // main rendering phase card (still keep non-render phases like Combining Video Parts instant).
              if (isMainRender && now - lastFfmpegStatsAtMs < 3000) {
                const pctM = statusMatch[1].match(/(\d+(?:\.\d+)?)\s*%/);
                if (pctM) lastKnownStatusPct = Math.min(99.9, Math.max(0, parseFloat(pctM[1])));
                return;
              }
              if (!isMainRender || now - lastUiUpdateMs >= 600) {
                lastUiUpdateMs = now;
                const formatted = formatRenderStatusProgress(statusMatch[1]);
                lastActiveDetail = formatted;
                lastActivePct = parseRenderPercent(formatted);
                pushRenderRunning(chatFile, formatted, {
                  status: "running",
                  canPause: controller.ipcSupported,
                  pauseTransition: controller.state === "pausing" ? "pausing" : null,
                  explicitPercent: lastActivePct,
                });
              }
            } else {
              // Classify explicit CLI log-level prefixes FIRST so non-fatal [VERBOSE]/[INFO]/[FFMPEG]/[DEBUG]
              // lines are never misidentified as errors or used to abort/retry an active render.
              const isExplicitVerboseOrInfo = /^\[(?:VERBOSE|INFO|FFMPEG|DEBUG)\]/i.test(trimmed);
              const isExplicitError = /^\[(?:ERROR|FATAL)\]/i.test(trimmed);
              const isExplicitWarning = /^\[(?:WARNING|WARN)\]/i.test(trimmed);
              const lower = trimmed.toLowerCase();

              if (isExplicitVerboseOrInfo) {
                addLog(`[Render Debug] ${trimmed}`, "debug");
              } else if (isExplicitError) {
                addLog(`[Render] ${trimmed}`);
                if (lower.includes('emote') && renderAttempt < 3 && !killedForRetry && !isTaskCancelled()) {
                  addLog(`[Render] Aborting attempt ${renderAttempt} due to emote fetch error.`);
                  killedForRetry = true;
                  void terminateChildTreeAndWait();
                }
              } else if (isExplicitWarning) {
                addLog(`[Render] ${trimmed}`);
              } else {
                const isUnprefixedFatal =
                  lower.includes('exception') ||
                  lower.includes('traceback') ||
                  lower.includes('fatal') ||
                  lower.includes('panic') ||
                  lower.includes('unhandled') ||
                  lower.includes('error:');
                if (isUnprefixedFatal) {
                  addLog(`[Render] ${trimmed}`);
                } else {
                  addLog(`[Render Debug] ${trimmed}`, "debug");
                }
              }
            }
          };

          const handleStderrLine = (rawLine: string) => {
            const trimmed = rawLine.trim();
            if (!trimmed) return;
            if (controller.state === "paused") return;

            // Detect ChatRenderCLI --progress-format ffmpeg aggregated stats lines:
            // frame=12345 fps=182.4 q=-0.0 size= 12056KiB time=00:03:25.75 bitrate= 480.2kbits/s speed=3.04x
            const isAggregatedFfmpegStats =
              /\bframe=\s*\d+/i.test(trimmed) && /\btime=\s*\d+:\d{2}:\d{2}/i.test(trimmed);

            if (isAggregatedFfmpegStats) {
              const now = Date.now();
              lastFfmpegStatsAtMs = now;
              const formatted = formatFfmpegStatsProgress(trimmed);
              if (formatted && now - lastUiUpdateMs >= 500) {
                lastUiUpdateMs = now;
                lastActiveDetail = formatted;
                lastActivePct = parseRenderPercent(formatted);
                pushRenderRunning(chatFile, formatted, {
                  status: "running",
                  canPause: controller.ipcSupported,
                  pauseTransition: controller.state === "pausing" ? "pausing" : null,
                  explicitPercent: lastActivePct,
                });
              }
              return;
            }

            fullRenderOutput += `${trimmed}\n`;
            if (fullRenderOutput.length > 500000) {
              fullRenderOutput = fullRenderOutput.slice(-500000);
            }
            addLog(`[Render Stderr] ${trimmed}`);
          };

          const cleanupRenderRun = () => {
            clearInterval(timeoutWatchdog);
            if (pendingIpcTimer) {
              clearTimeout(pendingIpcTimer);
              pendingIpcTimer = null;
            }
            if (pausedStartedAtMs > 0) {
              processPausedTotalMs += Math.max(0, Date.now() - pausedStartedAtMs);
              pausedStartedAtMs = 0;
            }
            batchPausedTotalMs += processPausedTotalMs;
            delete state.activeProcesses[taskId];
            activeRenderControllers.delete(taskId);
          };

          child.stdout?.on('data', (data: any) => {
            if (isTaskCancelled() || isTimedOut) return;
            const output = data.toString();
            fullRenderOutput += output;
            if (fullRenderOutput.length > 500000) {
              fullRenderOutput = fullRenderOutput.slice(-500000);
            }
            stdoutLineBuf += output;
            const lines = stdoutLineBuf.split(/\r?\n/);
            stdoutLineBuf = lines.pop() ?? "";
            for (const line of lines) {
              handleStdoutLine(line);
            }
          });

          child.stderr?.on('data', (data: any) => {
            if (isTaskCancelled() || isTimedOut) return;
            stderrLineBuf += data.toString();
            const lines = stderrLineBuf.split(/\r?\n|\r/);
            stderrLineBuf = lines.pop() ?? "";
            for (const line of lines) {
              handleStderrLine(line);
            }
          });

          child.on('error', (err: any) => {
            markChildClosed();
            cleanupRenderRun();
            if (isTimedOut) return;
            if (isTaskCancelled()) {
              resolveRender(false);
              return;
            }
            addLog(`[Render Error] Failed to start rendering process: ${err?.stack || err?.message || err}`);
            resolveRender(false);
          });

          child.on('close', (code: number | null) => {
            markChildClosed();
            cleanupRenderRun();
            if (stdoutLineBuf.trim()) handleStdoutLine(stdoutLineBuf);
            if (stderrLineBuf.trim()) handleStderrLine(stderrLineBuf);
            if (isTimedOut) return;
            if (isTaskCancelled()) {
              resolveRender(false);
              return;
            }
            if (killedForRetry) {
              resolveRender(false);
              return;
            }
            if (code !== 0) {
              addLog(`[Render] Chat rendering command failed with exit code ${code} for ${chatFile}.`);
              const completeOutput = fullRenderOutput.trim();
              if (completeOutput) {
                addLog(`[Render Complete Output]\n${completeOutput}`);
                const lowerOut = completeOutput.toLowerCase();
                if (!disableIpcControlFlag && lowerOut.includes('ipc-control')) {
                  disableIpcControlFlag = true;
                  addLog(`[Render] ChatRenderCLI binary rejected --ipc-control. Retrying without cooperative pause flag...`);
                } else if (!disableProgressFormatFlag && lowerOut.includes('progress-format')) {
                  disableProgressFormatFlag = true;
                  addLog(`[Render] ChatRenderCLI binary does not support --progress-format. Retrying with default progress format...`);
                } else if (!stripExtendedFlags && (lowerOut.includes('unrecognized') || lowerOut.includes('unknown option') || lowerOut.includes('is unknown'))) {
                  stripExtendedFlags = true;
                  addLog(`[Render] Detected legacy TwitchDownloaderCLI without ChatRenderCLI flags. Retrying with standard compatibility flags...`);
                }
              }
              if (renderAttempt >= 3) {
                pushRenderError(chatFile, `Exited with code ${code}`);
              }
              resolveRender(false);
            } else {
              resolveRender(true);
            }
          });
        });

        if (isTaskCancelled()) {
          try {
            if (fs.existsSync(outputPath)) {
              const stats = fs.statSync(outputPath);
              if (stats.size === 0) fs.unlinkSync(outputPath);
            }
          } catch (e) {}
          break;
        }

        if (!success && !isTaskCancelled()) {
          if (renderAttempt < 3) {
            renderAttempt++;
            addLog(`[Render] Preparing for retry ${renderAttempt}...`);
          } else {
            break;
          }
        }
      }

      if (tempPath && fs.existsSync(tempPath)) {
        try { fs.unlinkSync(tempPath); } catch (e) {}
      }

      if (isTaskCancelled()) {
        addLog(`[Render] Chat render cancelled by user: ${chatFile}.`);
        break;
      }

      if (!success) {
        return completedRenderedSegments; // Stop processing further segments if one fails
      }

      // Post-render duration verification against corresponding VOD container
      if (fs.existsSync(outputPath)) {
        completedRenderedSegments.push({
          chatJsonFilename: chatFile,
          renderedChatPath: outputPath,
        });
        try {
          totalRenderedBytes += (await fs.promises.stat(outputPath)).size;
        } catch (_) {}
        try {
          const renderedDur = await getVideoDurationSeconds(outputPath, state.config.tdPath);
          if (renderedDur > 0 && lastRenderedTargetSec <= 0) {
            lastRenderedTargetSec = renderedDur;
          }
          if (renderedDur > 0 && probedVideoDuration > 0) {
            const delta = renderedDur - probedVideoDuration;
            addLog(
              `[Render] Verified output duration for ${path.basename(outputPath)}: ${renderedDur.toFixed(2)}s vs VOD ${probedVideoDuration.toFixed(2)}s (delta: ${delta >= 0 ? "+" : ""}${delta.toFixed(2)}s).`
            );
          } else if (renderedDur > 0) {
            addLog(
              `[Render] Verified output duration for ${path.basename(outputPath)}: ${renderedDur.toFixed(2)}s.`
            );
          }
        } catch (_) {}
      }
    }

    if (isTaskCancelled()) {
      cancelledRenderTaskIds.delete(taskId);
      return [];
    }

    if (hasPipelineTask(pipelineTaskId)) {
      const remainingRenders = Object.values(state.activeTasks).filter(
        (t) => t.id !== pipelineTaskId && (t.id.startsWith('render_') || t.activeRenderTaskId) && t.status === 'running'
      );
      const otherJobsMsg = remainingRenders.length > 0 ? ` (${remainingRenders.length} other render task${remainingRenders.length === 1 ? '' : 's'} remaining)` : '';

      if (segments.length === 1) {
        addLog(`[Render] Chat render complete: ${segments[0].filename}.${otherJobsMsg}`);
      } else {
        addLog(`[Render] Chat renders complete for ${segments.length} files (${channelLogin}): ${segments.map(s => s.filename).join(', ')}.${otherJobsMsg}`);
      }

      const elapsedSec = Math.max(0.1, (Date.now() - batchStartWallMs - batchPausedTotalMs) / 1000);
      const summaryParts: string[] = [];
      if (totalRenderedBytes > 0) summaryParts.push(formatRenderSizeShort(totalRenderedBytes));
      if (segments.length === 1 && lastRenderedDims) {
        summaryParts.push(`${lastRenderedDims} ${lastRenderedCodec || "vp9"}`);
      } else if (segments.length > 1) {
        summaryParts.push(`${segments.length} files`);
      }
      if (elapsedSec > 0) summaryParts.push(formatRenderDurationShort(elapsedSec));
      if (segments.length === 1 && lastRenderedTargetSec > 0 && elapsedSec > 0.5) {
        const avgSpeed = lastRenderedTargetSec / elapsedSec;
        const avgFps = Math.round(avgSpeed * lastRenderedFps);
        summaryParts.push(`${avgFps} fps (${avgSpeed.toFixed(1)}x)`);
      }
      const summaryText = summaryParts.length > 0 ? summaryParts.join(" · ") : `Saved to ${folderPath}`;

      const hasPairedVideo = completedRenderedSegments.some((seg) => {
        const stem = seg.chatJsonFilename.replace(/\.json$/i, "");
        return (
          fs.existsSync(path.join(folderPath, `${stem}.mp4`)) ||
          fs.existsSync(path.join(folderPath, `${stem}.ts`))
        );
      });

      const fallbackDurationPatch =
        !state.activeTasks[pipelineTaskId]?.segmentDurationSec && lastRenderedTargetSec > 0
          ? { segmentDurationSec: lastRenderedTargetSec }
          : {};

      if (willTryAutoComposite && completedRenderedSegments.length > 0 && hasPairedVideo) {
        updatePipelineStage(
          pipelineTaskId,
          "chat_render",
          { status: "success", detail: summaryText, percent: 100 },
          {
            status: "running",
            activeRenderTaskId: null,
            canPause: null,
            pauseDisabledReason: null,
            pauseTransition: null,
            ...fallbackDurationPatch,
          }
        );
      } else {
        updatePipelineStage(
          pipelineTaskId,
          "chat_render",
          { status: "success", detail: summaryText, percent: 100 },
          {
            status: "success",
            actionRequired: false,
            activeRenderTaskId: null,
            canPause: null,
            pauseDisabledReason: null,
            pauseTransition: null,
            removePendingStagesAfter: "chat_render",
            ...fallbackDurationPatch,
            actions: [
              ...(hasPairedVideo ? [{ label: "Open Compositor", value: "open_compositor" }] : []),
              { label: "Open Folder", value: "open_folder" },
            ],
          }
        );
      }
    } else if (state.activeTasks[taskId] && !state.activeTasks[taskId].cancelled) {
      const remainingRenders = Object.values(state.activeTasks).filter(t => t.id !== taskId && t.id.startsWith('render_') && t.status === 'running');
      const otherJobsMsg = remainingRenders.length > 0 ? ` (${remainingRenders.length} other render task${remainingRenders.length === 1 ? '' : 's'} remaining)` : '';

      if (segments.length === 1) {
        addLog(`[Render] Chat render complete: ${segments[0].filename}.${otherJobsMsg}`);
      } else {
        addLog(`[Render] Chat renders complete for ${segments.length} files (${channelLogin}): ${segments.map(s => s.filename).join(', ')}.${otherJobsMsg}`);
      }

      const elapsedSec = Math.max(0.1, (Date.now() - batchStartWallMs - batchPausedTotalMs) / 1000);
      const completedLabel = segments.length === 1 ? segments[0].filename : `${segments.length} files`;
      const summaryParts: string[] = [];
      if (totalRenderedBytes > 0) {
        summaryParts.push(formatRenderSizeShort(totalRenderedBytes));
      }
      if (segments.length === 1 && lastRenderedDims) {
        summaryParts.push(`${lastRenderedDims} ${lastRenderedCodec || "vp9"}`);
      } else if (segments.length > 1) {
        summaryParts.push(`${segments.length} files`);
      }
      if (elapsedSec > 0) {
        summaryParts.push(formatRenderDurationShort(elapsedSec));
      }
      if (segments.length === 1 && lastRenderedTargetSec > 0 && elapsedSec > 0.5) {
        const avgSpeed = lastRenderedTargetSec / elapsedSec;
        const avgFps = Math.round(avgSpeed * lastRenderedFps);
        summaryParts.push(`${avgFps} fps (${avgSpeed.toFixed(1)}x)`);
      }
      const summaryText = summaryParts.length > 0 ? summaryParts.join(" · ") : `Saved to ${folderPath}`;

      updateTask(taskId, `Chat Rendered: ${completedLabel}`, summaryText, "success", false, [
        { label: "Open Compositor", value: "open_compositor" },
        { label: "Open Folder", value: "open_folder" },
      ]);
      state.activeTasks[taskId].folderPath = folderPath;
      state.activeTasks[taskId].channelLogin = channelLogin;
      if (segments.length === 1 && lastRenderedTargetSec > 0) {
        state.activeTasks[taskId].segmentDurationSec = lastRenderedTargetSec;
      }
    }
    cancelledRenderTaskIds.delete(taskId);
    return completedRenderedSegments;
  }

  export async function startManualChatRender(filePath: string, customWidth?: number, customHeight?: number) {
    const filename = path.basename(filePath);
    const folderPath = path.dirname(filePath);
    let channelLogin = "manual";
    
    // Attempt to extract channel name from JSON or filename
    try {
      if (fs.existsSync(filePath)) {
        const raw = await fs.promises.readFile(filePath, "utf8");
        const streamerMatch = raw.match(/"name":\s*"([^"]+)"/);
        if (streamerMatch && streamerMatch[1]) {
          channelLogin = streamerMatch[1];
        }
      }
    } catch (e) {}

    const resolvedProfile = getChatRenderDimensionsForChatFile(filePath);
    const width = customWidth || resolvedProfile.width;
    const height = customHeight || resolvedProfile.height;

    addLog(`[Manual Render] Initiating manual render for ${filePath} (${width}x${height}${resolvedProfile.isCustomProfile ? ` via profile "${resolvedProfile.matchedProfile}"` : ''})...`);
    return startChatRenderMultiple(channelLogin, folderPath, [{ filename, width, height }], { autoCompositeOverride: false });
  }

export function flushPendingChatWrites(session: any) {
  if (!session) return;
  if (session.chatFlushTimer) {
    clearTimeout(session.chatFlushTimer);
    session.chatFlushTimer = null;
  }
  if (!session.pendingChatWrites || session.pendingChatWrites.length === 0 || !session.chatStream) {
    return;
  }

  const batch = session.pendingChatWrites;
  session.pendingChatWrites = [];

  if (!session.usedFirstPartyEmotes) {
    session.usedFirstPartyEmotes = new Map<string, string>();
  }
  if (!session.usedTwitchBadges) {
    session.usedTwitchBadges = new Map<string, Set<string>>();
  }
  extractUsedEmotesAndBadgesFromComments(batch, undefined, session.usedFirstPartyEmotes, session.usedTwitchBadges);

  let ndjsonBatch = "";
  for (let i = 0; i < batch.length; i++) {
    ndjsonBatch += JSON.stringify(batch[i]) + "\n";
    session.commentsWritten = (session.commentsWritten || 0) + 1;
  }

  try {
    session.chatStream.write(ndjsonBatch);
    emitSessionsDelta();
  } catch (err: any) {
    console.error("[Chat] Error writing batched NDJSON comments:", err);
  }
}

export async function startLiveChatDownload(channelLogin: string, folderPath: string, streamId: string, twitchId: string, startTime: string) {
    const activeSession = state.activeDownloadSessions[channelLogin];
    if (activeSession && !activeSession.isStopped) {
      if (activeSession.chatWs && (activeSession.chatWs.readyState === WebSocket.OPEN || activeSession.chatWs.readyState === WebSocket.CONNECTING) && activeSession.chatStream) {
        return;
      }
    }

    addLog(`[Chat] Starting live chat recording for ${channelLogin} (append-only journal + Hermes overlays)...`);
    const folderDateMatch = folderPath.match(/_(\d{4}-\d{2}-\d{2})_/);
    const dateStr = folderDateMatch ? folderDateMatch[1] : formatLocalDateYYYYMMDD(startTime);
    const chatFilePath = path.join(folderPath, `chat_${dateStr}.json`);
    const commentsJournalPath = getCommentsJournalPath(chatFilePath);

    let isRecovery = false;
    let recoveredOffset = 0;
    let recoveredCommentsWritten = 0;
    const existingIds = new Set<string>();

    // 1. Recover from append-only `.comments.jsonl` journal if present
    if (fs.existsSync(commentsJournalPath)) {
      try {
        const journalRes = await readCommentsFromJournal(commentsJournalPath);
        for (const id of journalRes.seenIds) {
          existingIds.add(id);
        }
        recoveredOffset = journalRes.maxOffsetSec;
        recoveredCommentsWritten = journalRes.comments.length;
        if (recoveredCommentsWritten > 0) {
          isRecovery = true;
          addLog(`[Chat Recovery] Resuming append-only chat journal from offset ${recoveredOffset.toFixed(1)}s (${recoveredCommentsWritten} messages).`);
        }
      } catch (e: any) {
        addLog(`[Chat Recovery] Note reading .comments.jsonl journal: ${e.message}`);
      }
    }

    // 2. Seamless migration if resuming a pre-5.3.0 session that still has an open/legacy `chat_YYYY-MM-DD.json`
    if (fs.existsSync(chatFilePath)) {
      try {
        const legacyContent = await fs.promises.readFile(chatFilePath, 'utf8');
        const legacyParsed = safeParseChatData(legacyContent, chatFilePath);
        if (legacyParsed && Array.isArray(legacyParsed.comments) && legacyParsed.comments.length > 0) {
          let migratedLines = "";
          let migratedCount = 0;
          for (const c of legacyParsed.comments) {
            if (c && c._id && c._id !== "dummy-end-message" && !existingIds.has(c._id)) {
              existingIds.add(c._id);
              migratedLines += JSON.stringify(c) + "\n";
              migratedCount++;
              recoveredCommentsWritten++;
              const off = Number(c.content_offset_seconds) || 0;
              if (off > recoveredOffset) recoveredOffset = off;
            }
          }
          if (migratedLines) {
            await fs.promises.appendFile(commentsJournalPath, migratedLines, 'utf8');
          }
          isRecovery = true;
          // Remove unclosed legacy JSON now that all comments are safely persisted in `.comments.jsonl`
          await fs.promises.unlink(chatFilePath).catch(() => {});
          addLog(`[Chat Recovery] Migrated ${migratedCount} legacy chat messages into append-only journal (resume offset: ${recoveredOffset.toFixed(1)}s).`);
        }
      } catch (e: any) {
        addLog(`[Chat Recovery] Note inspecting legacy chat file: ${e.message}`);
      }
    }

    const chatStream = fs.createWriteStream(commentsJournalPath, { flags: 'a' });
    const eventsFilePath = getEventsSidecarPath(chatFilePath);
    const eventExistingIds = new Set<string>();
    let recoveredEventsCount = 0;
    if (fs.existsSync(eventsFilePath)) {
      try {
        const existingEvtLines = fs.readFileSync(eventsFilePath, 'utf8').split(/\r?\n/);
        for (const line of existingEvtLines) {
          if (!line.trim()) continue;
          try {
            const parsedEvt = JSON.parse(line);
            if (parsedEvt && parsedEvt._id && !eventExistingIds.has(parsedEvt._id)) {
              eventExistingIds.add(parsedEvt._id);
              recoveredEventsCount++;
            }
          } catch (_) {}
        }
      } catch (_) {}
    }

    if (state.activeDownloadSessions[channelLogin]) {
      state.activeDownloadSessions[channelLogin].chatStream = chatStream;
      state.activeDownloadSessions[channelLogin].chatFilePath = chatFilePath;
      state.activeDownloadSessions[channelLogin].commentsJournalPath = commentsJournalPath;
      state.activeDownloadSessions[channelLogin].eventsFilePath = eventsFilePath;
      state.activeDownloadSessions[channelLogin].eventExistingIds = eventExistingIds;
      state.activeDownloadSessions[channelLogin].commentsWritten = isRecovery ? recoveredCommentsWritten : 0;
      state.activeDownloadSessions[channelLogin].eventsWritten = recoveredEventsCount;
    }

    // Third-party BTTV/FFZ/7TV emotes are resolved from cache/CDN by ChatRenderCLI directly;
    // do not dump dataless metadata stubs into embeddedData.thirdParty.
    const headerObj = normalizeTwitchDownloaderSchema(
      {},
      {
        channelLogin,
        streamerId: twitchId,
        streamId,
        title: state.activeDownloadSessions[channelLogin]?.currentTitle || "",
        createdAt: startTime,
        gameName: state.activeDownloadSessions[channelLogin]?.currentGame || "",
        durationSec: 0,
      }
    );

    if (state.activeDownloadSessions[channelLogin]) {
      state.activeDownloadSessions[channelLogin].thirdPartyEmotes = [];
      state.activeDownloadSessions[channelLogin].twitchId = twitchId;
    }

    await writeChatSessionHeader(chatFilePath, headerObj).catch(() => {});

    const startTimestamp = new Date(startTime).getTime();
    const session = state.activeDownloadSessions[channelLogin];
    const currentVideoStartMs = session?.streamCreatedAtMs || session?.videoStartTimeMs || startTimestamp;
    const currentLiveOffset = Math.max(0, (Date.now() - currentVideoStartMs) / 1000.0);

    const shouldAutoBackfill = isRecovery && ((currentLiveOffset - recoveredOffset) > 15);
    const awaitsUserChoice = !isRecovery && (currentLiveOffset > 120);
    const preStreamEnabled = !isRecovery && (state.config.preStreamChatEnabled ?? true);
    let isBackfilling = shouldAutoBackfill;
    let isSeedingPreStream = preStreamEnabled && !awaitsUserChoice && !shouldAutoBackfill;
    let liveBuffer: any[] = [];

    if (session) {
      session.isAwaitingBackfillChoice = awaitsUserChoice;
      session.liveChatBuffer = liveBuffer;
      session.chatExistingIds = existingIds;
    }

    const appendJournalBatch = (commentsToWrite: any[]): number => {
      let count = 0;
      let ndjson = "";
      const s = state.activeDownloadSessions[channelLogin];
      for (const comment of commentsToWrite) {
        if (!comment || !comment._id || existingIds.has(comment._id)) continue;
        ndjson += JSON.stringify(comment) + "\n";
        existingIds.add(comment._id);
        if (s) s.commentsWritten = (s.commentsWritten || 0) + 1;
        count++;
      }
      if (ndjson) {
        chatStream.write(ndjson);
      }
      return count;
    };

    const trackSnapshotAssetsOnSession = (commentsList: any[], pinnedBadges: { _id: string; version: string }[]) => {
      const s = state.activeDownloadSessions[channelLogin];
      if (!s) return;
      if (!s.usedFirstPartyEmotes) s.usedFirstPartyEmotes = new Map<string, string>();
      if (!s.usedTwitchBadges) s.usedTwitchBadges = new Map<string, Set<string>>();
      if (commentsList.length > 0) {
        extractUsedEmotesAndBadgesFromComments(commentsList, undefined, s.usedFirstPartyEmotes, s.usedTwitchBadges);
      }
      for (const b of pinnedBadges) {
        if (b && b._id && b.version) {
          if (!s.usedTwitchBadges.has(b._id)) {
            s.usedTwitchBadges.set(b._id, new Set<string>());
          }
          s.usedTwitchBadges.get(b._id)!.add(b.version);
        }
      }
    };

    if (awaitsUserChoice) {
      addLog(`[Chat] Stream was already live (${Math.round(currentLiveOffset / 60)}m). Buffering live chat awaiting user backfill selection...`);
      // Best-effort pre-stream snapshot (Robotty `before=<streamCreatedAtMs>` can reach pre-stream chat even hours into a broadcast)
      const maxMidStreamJoinSec = 6 * 3600;
      if (preStreamEnabled && currentLiveOffset <= maxMidStreamJoinSec) {
        fetchPreStreamSnapshot({
          channelLogin,
          twitchId,
          streamId,
          streamCreatedAtMs: currentVideoStartMs,
          maxMessages: state.config.preStreamChatMaxMessages ?? 45,
          lookbackMins: state.config.preStreamChatLookbackMins ?? 60,
          dynamicLookback: state.config.preStreamChatDynamicLookback ?? true,
          skipStartupLive: true,
        }).then((snap) => {
          const curS = state.activeDownloadSessions[channelLogin];
          if (!curS || curS.isStopped) return;
          if (snap.seededPreStreamComments.length > 0) {
            curS.preStreamSeedComments = snap.seededPreStreamComments;
            trackSnapshotAssetsOnSession(snap.seededPreStreamComments, snap.pinnedBadges);
            const spanNote = snap.oldestPreStreamAgeLabel
              ? snap.expandedBeyondLookback
                ? ` (dynamic window back to ${snap.oldestPreStreamAgeLabel})`
                : ` (oldest ${snap.oldestPreStreamAgeLabel})`
              : "";
            addLog(`[Pre-Stream Chat] Cached ${snap.preStreamMessageCount} pre-stream message(s) + Go-Live divider for @${channelLogin}${spanNote} (ready if Full VOD backfill is selected).`);
          }
        }).catch(() => {});
      }
    } else if (shouldAutoBackfill) {
      addLog(`[Chat] Recovering missing gap (${recoveredOffset.toFixed(1)}s -> ${currentLiveOffset.toFixed(1)}s) chat backfill...`);
      const autoBackfillPromise = downloadVodChat(
        channelLogin,
        folderPath,
        true,
        chatFilePath,
        recoveredOffset,
        isRecovery,
        recoveredCommentsWritten,
        currentLiveOffset + 15,
        existingIds
      ).then((result) => {
        if (!result || !result.backfillComments || result.backfillComments.length === 0) {
          addLog(`[Chat] No missing gap messages returned from VOD chat or VOD not yet published.`);
        } else {
          const gapCount = appendJournalBatch(result.backfillComments);
          addLog(`[Chat] Backfill appended ${gapCount} missing gap messages.`);
        }

        const liveCount = appendJournalBatch(liveBuffer);
        addLog(`[Chat] Merged ${liveCount} buffered live messages. Seamless chat resume active.`);
        isBackfilling = false;
        liveBuffer = [];
      }).catch(err => {
        addLog(`[Chat] Backfill error: ${err.message}. Resuming normal live chat.`);
        appendJournalBatch(liveBuffer);
        isBackfilling = false;
        liveBuffer = [];
      }).finally(() => {
        if (state.activeDownloadSessions[channelLogin]?.activeChatBackfillPromise === autoBackfillPromise) {
          state.activeDownloadSessions[channelLogin].activeChatBackfillPromise = null;
        }
      });

      if (session) {
        session.activeChatBackfillPromise = autoBackfillPromise;
      }
    } else if (isSeedingPreStream) {
      const preStreamPromise = fetchPreStreamSnapshot({
        channelLogin,
        twitchId,
        streamId,
        streamCreatedAtMs: currentVideoStartMs,
        maxMessages: state.config.preStreamChatMaxMessages ?? 45,
        lookbackMins: state.config.preStreamChatLookbackMins ?? 60,
        dynamicLookback: state.config.preStreamChatDynamicLookback ?? true,
        skipStartupLive: false,
      }).then((snap) => {
        const curS = state.activeDownloadSessions[channelLogin];
        if (!curS || curS.isStopped) return;

        const allSnapComments = [...snap.seededPreStreamComments, ...snap.startupLiveComments];
        trackSnapshotAssetsOnSession(allSnapComments, snap.pinnedBadges);

        if (allSnapComments.length > 0) {
          appendJournalBatch(allSnapComments);
        }
        for (const evt of snap.initialEvents) {
          appendBroadcastEvent(channelLogin, evt);
        }

        if (snap.preStreamMessageCount > 0 || snap.startupLiveComments.length > 0 || snap.initialEvents.length > 0) {
          const parts: string[] = [];
          if (snap.preStreamMessageCount > 0) {
            const spanNote = snap.oldestPreStreamAgeLabel
              ? snap.expandedBeyondLookback
                ? ` [dynamic window back to ${snap.oldestPreStreamAgeLabel}]`
                : ` [oldest ${snap.oldestPreStreamAgeLabel}]`
              : "";
            parts.push(`${snap.preStreamMessageCount} pre-stream message(s)${spanNote} + Go-Live divider`);
          }
          if (snap.startupLiveComments.length > 0) {
            parts.push(`${snap.startupLiveComments.length} startup-gap message(s)`);
          }
          if (snap.initialEvents.length > 0) {
            parts.push(`${snap.initialEvents.length} initial overlay/moderation event(s)`);
          }
          addLog(`[Pre-Stream Chat] Seeded Frame 0:00 for @${channelLogin} via ${snap.source}: ${parts.join(", ")}.`);
          emitSessionsDelta();
        }
      }).catch((err: any) => {
        addLog(`[Pre-Stream Chat] Non-fatal snapshot notice for @${channelLogin}: ${err.message}`);
      }).finally(() => {
        if (liveBuffer.length > 0) {
          appendJournalBatch(liveBuffer);
          liveBuffer.length = 0;
        }
        isSeedingPreStream = false;
        if (state.activeDownloadSessions[channelLogin]?.activeChatBackfillPromise === preStreamPromise) {
          state.activeDownloadSessions[channelLogin].activeChatBackfillPromise = null;
        }
      });

      if (session) {
        session.activeChatBackfillPromise = preStreamPromise;
      }
    }

    const enqueueComment = (tdComment: any) => {
      const curSessionForTrack = state.activeDownloadSessions[channelLogin];
      if (curSessionForTrack) {
        if (!curSessionForTrack.usedFirstPartyEmotes) {
          curSessionForTrack.usedFirstPartyEmotes = new Map<string, string>();
        }
        if (!curSessionForTrack.usedTwitchBadges) {
          curSessionForTrack.usedTwitchBadges = new Map<string, Set<string>>();
        }
        extractUsedEmotesAndBadgesFromComments(
          [tdComment],
          undefined,
          curSessionForTrack.usedFirstPartyEmotes,
          curSessionForTrack.usedTwitchBadges
        );
      }

      if (isSeedingPreStream || isBackfilling || state.activeDownloadSessions[channelLogin]?.isAwaitingBackfillChoice) {
        liveBuffer.push(tdComment);
      } else if (state.activeDownloadSessions[channelLogin]) {
        const curSession = state.activeDownloadSessions[channelLogin];
        if (existingIds.has(tdComment._id)) {
          return;
        }
        existingIds.add(tdComment._id);

        if (!curSession.pendingChatWrites) {
          curSession.pendingChatWrites = [];
        }
        curSession.pendingChatWrites.push(tdComment);

        if (curSession.pendingChatWrites.length >= 25) {
          flushPendingChatWrites(curSession);
        } else if (!curSession.chatFlushTimer) {
          curSession.chatFlushTimer = setTimeout(() => {
            curSession.chatFlushTimer = null;
            flushPendingChatWrites(curSession);
          }, 1500);
        }
      }
    };

    const computeOffsetSec = (eventTsMs: number): number => {
      const curSession = state.activeDownloadSessions[channelLogin];
      const startMs = (curSession && curSession.videoStartTimeMs) ? curSession.videoStartTimeMs : startTimestamp;
      return Math.max(0.02, parseFloat(((eventTsMs - startMs) / 1000.0).toFixed(3)));
    };

      const gifterSenderCountCache = new Map<string, number>();
      const rewardMetadataCache = new Map<string, { title: string; cost: number; prompt: string; background_color: string }>();
      const lastRoomState: {
        emote_only?: boolean;
        subs_only?: boolean;
        slow_seconds?: number;
        followers_only_minutes?: number;
        r9k?: boolean;
      } = {};

    function connectWebSocket() {
      const activeSession = state.activeDownloadSessions[channelLogin];
      if (!activeSession || activeSession.isStopped) {
        return;
      }

      let lastActivityMs = Date.now();
      let heartbeatInterval: NodeJS.Timeout | null = null;

      const clearHeartbeat = () => {
        if (heartbeatInterval) {
          clearInterval(heartbeatInterval);
          heartbeatInterval = null;
        }
        if (activeSession.chatHeartbeatInterval) {
          clearInterval(activeSession.chatHeartbeatInterval);
          activeSession.chatHeartbeatInterval = null;
        }
      };

      const recordActivity = () => {
        lastActivityMs = Date.now();
      };

      const ws = new WebSocket('wss://irc-ws.chat.twitch.tv:443');
      activeSession.chatWs = ws;

      const handleOpen = () => {
        if (!state.activeDownloadSessions[channelLogin] || state.activeDownloadSessions[channelLogin].isStopped) {
          clearHeartbeat();
          try { ws.terminate(); } catch (e) { ws.close(); }
          return;
        }
        recordActivity();
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send('NICK justinfan' + Math.floor(Math.random() * 100000));
        ws.send(`JOIN #${channelLogin}`);
        state.activeDownloadSessions[channelLogin].ircConnected = true;
        emitSessionsDelta(true);
        addLog(`[Chat] Connected to live IRCv3 chat for ${channelLogin} (capturing PRIVMSG, USERNOTICE, CLEARCHAT, CLEARMSG, ROOMSTATE).`);

        clearHeartbeat();
        heartbeatInterval = setInterval(() => {
          const curSession = state.activeDownloadSessions[channelLogin];
          if (!curSession || curSession.isStopped || ws.readyState !== WebSocket.OPEN) {
            clearHeartbeat();
            return;
          }

          const idleMs = Date.now() - lastActivityMs;
          if (idleMs > 90_000) {
            addLog(`[Chat] WebSocket silence for ${(idleMs / 1000).toFixed(0)}s on @${channelLogin} (half-open socket detected). Terminating connection to force reconnect...`);
            clearHeartbeat();
            try {
              ws.terminate();
            } catch (e) {
              try { ws.close(); } catch (err) {}
            }
          } else if (idleMs > 60_000) {
            try {
              ws.send('PING :tmi.twitch.tv');
            } catch (err: any) {
              addLog(`[Chat] Failed to send heartbeat PING for @${channelLogin}: ${err.message}`);
            }
          }
        }, 15_000);
        activeSession.chatHeartbeatInterval = heartbeatInterval;
      };

      const handleMessage = (data: WebSocket.Data) => {
        recordActivity();
        const currentSession = state.activeDownloadSessions[channelLogin];
        if (!currentSession || currentSession.isStopped) return;

        const messages = data.toString().split('\r\n');
        for (const msg of messages) {
          if (!msg) continue;
          if (msg.startsWith('PING')) {
            ws.send('PONG :tmi.twitch.tv');
            continue;
          }

          if (!msg.startsWith('@')) continue;
          const parsed = parseIrcMessage(msg);
          if (!parsed) continue;

          const chatSentTs = parseInt(parsed.tags['tmi-sent-ts'] || Date.now().toString(), 10) || Date.now();
          const contentOffsetSeconds = computeOffsetSec(chatSentTs);

          // 1. Standard & Enriched Chat Messages (PRIVMSG)
          if (parsed.command === 'PRIVMSG') {
            let msgBody = parsed.message;
            let isAction = false;
            let emotesTag = parsed.tags.emotes || "";

            if (msgBody.startsWith('\x01ACTION ') && msgBody.endsWith('\x01')) {
              msgBody = msgBody.substring(8, msgBody.length - 1);
              isAction = true;

              if (emotesTag) {
                const shiftedEmotes = [];
                for (const group of emotesTag.split('/')) {
                  const [id, positions] = group.split(':');
                  if (!positions) continue;
                  const shiftedPositions = positions.split(',').map(pos => {
                    const [start, end] = pos.split('-');
                    return `${Math.max(0, parseInt(start, 10) - 8)}-${Math.max(0, parseInt(end, 10) - 8)}`;
                  }).join(',');
                  shiftedEmotes.push(`${id}:${shiftedPositions}`);
                }
                emotesTag = shiftedEmotes.join('/');
              }
            }

            const isFirstMsg = parsed.tags['first-msg'] === '1';
            const isReturningChatter = parsed.tags['returning-chatter'] === '1';
            const isSubscriber = parsed.tags['subscriber'] === '1';
            const isMod = parsed.tags['mod'] === '1';
            const isVip = parsed.tags['vip'] === '1' || (parsed.tags.badges || '').includes('vip/');
            const msgIdType = parsed.tags['msg-id'] || "";
            const isHighlighted = msgIdType === 'highlighted-message';
            const customRewardId = parsed.tags['custom-reward-id'] || "";
            const bitsSpent = parseInt(parsed.tags['bits'] || '0', 10) || 0;

            const userNoticeParams: Record<string, string> = {};
            for (const key of [
              'first-msg', 'returning-chatter', 'msg-id', 'custom-reward-id', 'animation-id',
              'msg-param-emote-id',
              'reply-parent-msg-id', 'reply-parent-user-id', 'reply-parent-user-login',
              'reply-parent-display-name', 'reply-parent-msg-body',
              'reply-thread-parent-msg-id', 'reply-thread-parent-user-login',
              'pinned-chat-paid-amount', 'pinned-chat-paid-currency',
              'pinned-chat-paid-exponent', 'pinned-chat-paid-level', 'pinned-chat-paid-is-system-message',
              'source-room-id', 'source-id', 'source-badges'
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
              custom_reward_id: customRewardId || null
            };

            if (customRewardId && rewardMetadataCache.has(customRewardId)) {
              const cachedReward = rewardMetadataCache.get(customRewardId)!;
              eventData.reward_title = cachedReward.title;
              eventData.reward_cost = cachedReward.cost;
              eventData.reward_prompt = cachedReward.prompt;
              eventData.reward_background_color = cachedReward.background_color;
            }

            if (parsed.tags['reply-parent-msg-id']) {
              eventData.reply = {
                parent_msg_id: parsed.tags['reply-parent-msg-id'],
                parent_user_id: parsed.tags['reply-parent-user-id'] || "",
                parent_user_login: parsed.tags['reply-parent-user-login'] || "",
                parent_display_name: parsed.tags['reply-parent-display-name'] || "",
                parent_msg_body: parsed.tags['reply-parent-msg-body'] || "",
                thread_parent_msg_id: parsed.tags['reply-thread-parent-msg-id'] || "",
                thread_user_login: parsed.tags['reply-thread-parent-user-login'] || ""
              };
            }

            if (msgIdType === 'gigantified-emote-message' || msgIdType === 'animated-message' || msgIdType === 'message-effect' || parsed.tags['animation-id']) {
              let powerUpEmoteId = parsed.tags['msg-param-emote-id'] || null;
              if (!powerUpEmoteId && emotesTag) {
                const groups = emotesTag.split('/').filter(Boolean);
                if (groups.length > 0) {
                  powerUpEmoteId = groups[groups.length - 1].split(':')[0] || null;
                }
              }
              eventData.power_up = {
                type: msgIdType || 'message-effect',
                emote_id: powerUpEmoteId,
                animation_id: parsed.tags['animation-id'] || null
              };
            }

            if (parsed.tags['pinned-chat-paid-amount']) {
              const rawAmt = parseInt(parsed.tags['pinned-chat-paid-amount'], 10) || 0;
              const exp = parseInt(parsed.tags['pinned-chat-paid-exponent'] || '2', 10);
              const decAmt = parseFloat((rawAmt / Math.pow(10, exp)).toFixed(Math.max(0, exp)));
              eventData.hype_chat = {
                amount: rawAmt,
                exponent: exp,
                DecimalAmount: decAmt,
                decimal_amount: decAmt,
                currency: parsed.tags['pinned-chat-paid-currency'] || "USD",
                level: parsed.tags['pinned-chat-paid-level'] || "ONE",
                is_system_message: parsed.tags['pinned-chat-paid-is-system-message'] === '1'
              };
            }

            if (parsed.tags['source-room-id']) {
              eventData.shared_chat = {
                source_room_id: parsed.tags['source-room-id'],
                source_msg_id: parsed.tags['source-id'] || "",
                source_badges: parsed.tags['source-badges'] || ""
              };
            }

            const tdComment: any = {
              _id: parsed.tags.id || `msg-${chatSentTs}-${Math.random().toString(36).slice(2, 8)}`,
              created_at: new Date(chatSentTs).toISOString(),
              updated_at: new Date(chatSentTs).toISOString(),
              channel_id: twitchId,
              content_type: "video",
              content_id: streamId,
              content_offset_seconds: contentOffsetSeconds,
              commenter: {
                display_name: parsed.tags['display-name'] || parsed.username,
                _id: parsed.tags['user-id'] || "",
                name: parsed.username,
                type: "user",
                bio: "",
                created_at: new Date(chatSentTs).toISOString(),
                updated_at: new Date(chatSentTs).toISOString(),
                logo: ""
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
                user_notice_params: userNoticeParams
              },
              event_type: customRewardId ? "channel_points_custom_reward_redemption" : "chat_message",
              event_data: eventData
            };

            enqueueComment(tdComment);
            continue;
          }

          // 2. Subscriptions, Gift Subs, Raids, Announcements, Watch Streaks (USERNOTICE)
          if (parsed.command === 'USERNOTICE') {
            const msgId = parsed.tags['msg-id'] || 'usernotice';
            const systemMsg = parsed.tags['system-msg'] || "";
            const userMsg = parsed.message || "";
            const emotesTag = parsed.tags.emotes || "";
            const displayBody = userMsg || systemMsg;
            const fragments = userMsg
              ? buildFragments(userMsg, emotesTag)
              : [{ text: systemMsg }];

            const userNoticeParams: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsed.tags)) {
              if (k === 'msg-id' || k === 'system-msg' || k.startsWith('msg-param-') || k === 'login' || k === 'display-name') {
                userNoticeParams[k] = v;
              }
            }

            const loginName = parsed.tags['login'] || parsed.username || "twitch";
            const displayName = parsed.tags['display-name'] || loginName || "Twitch";
            const userId = parsed.tags['user-id'] || "0";
            const originId = parsed.tags['msg-param-origin-id'] || "";

            // Resolve sender lifetime gift count across submysterygift and child subgift notices
            const rawSenderCountStr = parsed.tags['msg-param-sender-count'] ?? parsed.tags['msg-param-cumulative-gift-count'];
            const parsedSenderCount = rawSenderCountStr !== undefined && rawSenderCountStr !== ""
              ? parseInt(rawSenderCountStr, 10)
              : NaN;

            let effectiveSenderCount: number | null = (!isNaN(parsedSenderCount) && parsedSenderCount > 0)
              ? parsedSenderCount
              : null;

            if (effectiveSenderCount !== null) {
              if (originId) gifterSenderCountCache.set(`origin:${originId}`, effectiveSenderCount);
              if (userId && userId !== "0") gifterSenderCountCache.set(`uid:${userId}`, effectiveSenderCount);
              if (loginName && loginName !== "twitch") gifterSenderCountCache.set(`login:${loginName.toLowerCase()}`, effectiveSenderCount);
            } else if (msgId === 'subgift' || msgId === 'submysterygift' || msgId === 'communitypayforward') {
              const cachedCount =
                (originId ? gifterSenderCountCache.get(`origin:${originId}`) : undefined) ??
                (userId && userId !== "0" ? gifterSenderCountCache.get(`uid:${userId}`) : undefined) ??
                (loginName ? gifterSenderCountCache.get(`login:${loginName.toLowerCase()}`) : undefined);
              if (cachedCount !== undefined && cachedCount > 0) {
                effectiveSenderCount = cachedCount;
              }
            }

            if (effectiveSenderCount !== null && effectiveSenderCount > 0) {
              userNoticeParams['msg-param-sender-count'] = String(effectiveSenderCount);
            } else if (userNoticeParams['msg-param-sender-count'] === '0' || userNoticeParams['msg-param-sender-count'] === '') {
              delete userNoticeParams['msg-param-sender-count'];
            }

            const commentEventType = 'usernotice';

            const tdNoticeComment: any = {
              _id: parsed.tags.id || `usernotice-${chatSentTs}-${Math.random().toString(36).slice(2, 8)}`,
              created_at: new Date(chatSentTs).toISOString(),
              updated_at: new Date(chatSentTs).toISOString(),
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
                created_at: new Date(chatSentTs).toISOString(),
                updated_at: new Date(chatSentTs).toISOString(),
                logo: ""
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
                user_notice_params: userNoticeParams
              },
              event_type: commentEventType,
              event_data: {
                notice_type: msgId,
                category: msgId,
                system_message: systemMsg,
                user_message: userMsg,
                announcement_color: parsed.tags['msg-param-color'] || null,
                cumulative_months: parsed.tags['msg-param-cumulative-months'] ? parseInt(parsed.tags['msg-param-cumulative-months'], 10) : null,
                streak_months: parsed.tags['msg-param-streak-months'] ? parseInt(parsed.tags['msg-param-streak-months'], 10) : null,
                sub_plan: parsed.tags['msg-param-sub-plan'] || null,
                sub_plan_name: parsed.tags['msg-param-sub-plan-name'] || null,
                recipient_id: parsed.tags['msg-param-recipient-id'] || null,
                recipient_user_id: parsed.tags['msg-param-recipient-id'] || null,
                recipient_user_name: parsed.tags['msg-param-recipient-user-name'] || null,
                recipient_user_login: parsed.tags['msg-param-recipient-user-name'] || null,
                recipient_display_name: parsed.tags['msg-param-recipient-display-name'] || null,
                mass_gift_count: parsed.tags['msg-param-mass-gift-count'] ? parseInt(parsed.tags['msg-param-mass-gift-count'], 10) : null,
                sender_total_gifts: effectiveSenderCount,
                raid_viewer_count: parsed.tags['msg-param-viewerCount'] ? parseInt(parsed.tags['msg-param-viewerCount'], 10) : null,
                raid_display_name: parsed.tags['msg-param-displayName'] || null,
                milestone_category: parsed.tags['msg-param-category'] || null,
                milestone_value: parsed.tags['msg-param-value'] ? parseInt(parsed.tags['msg-param-value'], 10) : null,
                milestone_reward: parsed.tags['msg-param-copoReward'] ? parseInt(parsed.tags['msg-param-copoReward'], 10) : null,
                params: userNoticeParams
              }
            };

            enqueueComment(tdNoticeComment);
            currentSession.eventsWritten = (currentSession.eventsWritten || 0) + 1;
            continue;
          }

          // 3. Moderator Timeouts, Permanent Bans & Chat Clears (CLEARCHAT)
          if (parsed.command === 'CLEARCHAT') {
            const targetUserLogin = (parsed.message || "").trim();
            const targetUserId = parsed.tags['target-user-id'] || "";
            const banDurationRaw = parsed.tags['ban-duration'];
            const banDurationSeconds = banDurationRaw !== undefined && banDurationRaw !== "" ? parseInt(banDurationRaw, 10) : null;
            const action = !targetUserLogin
              ? 'clear_all'
              : banDurationSeconds !== null
              ? 'timeout'
              : 'ban';

            appendBroadcastEvent(channelLogin, {
              _id: parsed.tags.id || `clearchat-${chatSentTs}-${targetUserLogin || 'all'}-${Math.random().toString(36).slice(2, 6)}`,
              created_at: new Date(chatSentTs).toISOString(),
              content_offset_seconds: contentOffsetSeconds,
              source: 'irc',
              type: 'clearchat',
              event_type: 'clearchat',
              category: action === 'clear_all' ? 'clear_chat' : action,
              action,
              data: {
                action,
                target_user_id: targetUserId || null,
                target_user_login: targetUserLogin || null,
                ban_duration_seconds: banDurationSeconds,
                room_id: parsed.tags['room-id'] || twitchId
              }
            });
            continue;
          }

          // 4. Single Message Deletion by Moderator (CLEARMSG)
          if (parsed.command === 'CLEARMSG') {
            const targetMsgId = parsed.tags['target-msg-id'] || "";
            const targetUserLogin = parsed.tags['login'] || "";
            const deletedBody = parsed.message || "";

            appendBroadcastEvent(channelLogin, {
              _id: `clearmsg-${chatSentTs}-${targetMsgId || Math.random().toString(36).slice(2, 7)}`,
              created_at: new Date(chatSentTs).toISOString(),
              content_offset_seconds: contentOffsetSeconds,
              source: 'irc',
              type: 'clearmsg',
              event_type: 'clearmsg',
              category: 'delete_message',
              data: {
                target_msg_id: targetMsgId,
                target_user_login: targetUserLogin,
                deleted_body: deletedBody,
                deleted_message_body: deletedBody,
                room_id: parsed.tags['room-id'] || twitchId
              }
            });
            continue;
          }

          // 5. Chat Room Mode Changes (ROOMSTATE)
          if (parsed.command === 'ROOMSTATE') {
            const stateChanges: Record<string, any> = {
              emote_only: null,
              subs_only: null,
              slow_seconds: null,
              followers_only_minutes: null,
              r9k: null
            };
            let hasDelta = false;

            if (parsed.tags['emote-only'] !== undefined) {
              const val = parsed.tags['emote-only'] === '1';
              if (lastRoomState.emote_only !== val) {
                lastRoomState.emote_only = val;
                stateChanges.emote_only = val;
                hasDelta = true;
              }
            }
            if (parsed.tags['subs-only'] !== undefined) {
              const val = parsed.tags['subs-only'] === '1';
              if (lastRoomState.subs_only !== val) {
                lastRoomState.subs_only = val;
                stateChanges.subs_only = val;
                hasDelta = true;
              }
            }
            if (parsed.tags['slow'] !== undefined) {
              const val = parseInt(parsed.tags['slow'], 10) || 0;
              if (lastRoomState.slow_seconds !== val) {
                lastRoomState.slow_seconds = val;
                stateChanges.slow_seconds = val;
                stateChanges.slow_mode_seconds = val;
                hasDelta = true;
              }
            }
            if (parsed.tags['followers-only'] !== undefined) {
              const val = parseInt(parsed.tags['followers-only'], 10);
              const normVal = Number.isFinite(val) ? val : -1;
              if (lastRoomState.followers_only_minutes !== normVal) {
                lastRoomState.followers_only_minutes = normVal;
                stateChanges.followers_only_minutes = normVal;
                hasDelta = true;
              }
            }
            if (parsed.tags['r9k'] !== undefined) {
              const val = parsed.tags['r9k'] === '1';
              if (lastRoomState.r9k !== val) {
                lastRoomState.r9k = val;
                stateChanges.r9k = val;
                stateChanges.r9k_unique_chat = val;
                hasDelta = true;
              }
            }

            if (hasDelta) {
              appendBroadcastEvent(channelLogin, {
                _id: `roomstate-${chatSentTs}-${Math.random().toString(36).slice(2, 7)}`,
                created_at: new Date(chatSentTs).toISOString(),
                content_offset_seconds: contentOffsetSeconds,
                source: 'irc',
                type: 'roomstate',
                event_type: 'roomstate',
                category: 'roomstate_updated',
                data: stateChanges
              });
            }
            continue;
          }
        }
      };

      const cleanupListeners = () => {
        clearHeartbeat();
        ws.removeListener('open', handleOpen);
        ws.removeListener('message', handleMessage);
        ws.removeListener('close', handleClose);
        ws.removeListener('error', handleError);
        ws.removeListener('ping', recordActivity);
        ws.removeListener('pong', recordActivity);
      };

      const handleClose = () => {
        cleanupListeners();
        addLog(`[Chat] Live chat connection closed.`);
        const currentSession = state.activeDownloadSessions[channelLogin];
        if (currentSession) {
          currentSession.ircConnected = false;
          emitSessionsDelta(true);
          flushPendingChatWrites(currentSession);
        }
        if (currentSession && !currentSession.isStopped) {
          if (currentSession.chatReconnectTimer) {
            clearTimeout(currentSession.chatReconnectTimer);
          }
          addLog(`[Chat] Reconnecting to live chat for ${channelLogin} in 5 seconds...`);
          currentSession.chatReconnectTimer = setTimeout(() => {
            if (state.activeDownloadSessions[channelLogin] && !state.activeDownloadSessions[channelLogin].isStopped) {
              connectWebSocket();
            }
          }, 5000);
        }
      };

      const handleError = (err: any) => {
        addLog(`[Chat] WebSocket error: ${err.message}`);
      };

      ws.on('open', handleOpen);
      ws.on('message', handleMessage);
      ws.on('ping', recordActivity);
      ws.on('pong', recordActivity);
      ws.on('close', handleClose);
      ws.on('error', handleError);
    }

    connectWebSocket();
    attachHermesOverlayClient({
      channelLogin,
      twitchId,
      rewardMetadataCache,
      computeOffsetSec,
      appendBroadcastEvent,
    });
  }

  /**
   * Resolves a pending backfill choice for live chat (Full VOD, Current Game Only, or No Backfill).
   * Appends cleanly to `.comments.jsonl` ensuring seamless ordering and zero duplicate messages.
   */
  export async function resolveLiveChatBackfill(
    channelLogin: string,
    mode: 'full' | 'current_game' | 'none',
    startOffsetSec = 0,
    gameName?: string
  ) {
    const session = state.activeDownloadSessions[channelLogin];
    if (!session || !session.chatStream) return;

    const chatStream = session.chatStream;
    const existingIds = session.chatExistingIds || new Set<string>();
    const liveBuffer = session.liveChatBuffer || [];

    const writeJournalLines = (comments: any[], recomputeBroadcastOffsetMs?: number): number => {
      let count = 0;
      let ndjson = "";
      for (const comment of comments) {
        if (!comment || !comment._id || existingIds.has(comment._id)) continue;
        if (recomputeBroadcastOffsetMs && comment.created_at) {
          const t = new Date(comment.created_at).getTime();
          if (Number.isFinite(t)) {
            comment.content_offset_seconds = Math.max(0, parseFloat(((t - recomputeBroadcastOffsetMs) / 1000.0).toFixed(3)));
          }
        }
        ndjson += JSON.stringify(comment) + "\n";
        session.commentsWritten = (session.commentsWritten || 0) + 1;
        existingIds.add(comment._id);
        count++;
      }
      if (ndjson) {
        chatStream.write(ndjson);
      }
      return count;
    };

    if (mode === 'none') {
      session.isAwaitingBackfillChoice = false;
      const liveCount = writeJournalLines(liveBuffer);
      session.liveChatBuffer = [];
      addLog(`[Chat] User chose No Backfill. Appended ${liveCount} buffered live messages. Continuing live chat.`);
      return;
    }

    const offsetToStart = mode === 'full' ? 0 : Math.max(0, startOffsetSec);
    const broadcastStartMs = session.streamCreatedAtMs || session.videoStartTimeMs || (session.startTime ? new Date(session.startTime).getTime() : Date.now());
    const currentLiveOffset = Math.max(offsetToStart + 300, (Date.now() - broadcastStartMs) / 1000.0);

    // Align active session timeline to broadcast timeline so live IRC offsets remain synchronized with backfill
    session.videoStartTimeMs = broadcastStartMs;

    addLog(`[Chat] Starting VOD chat backfill (${mode === 'full' ? 'Full VOD' : `Current Game from ${offsetToStart}s`}) up to ${currentLiveOffset.toFixed(1)}s...`);

    try {
      const result = await downloadVodChat(
        channelLogin,
        session.folderPath,
        true,
        session.chatFilePath!,
        offsetToStart,
        false,
        session.commentsWritten,
        currentLiveOffset + 60,
        existingIds
      );

      if (result && result.backfillComments && result.backfillComments.length > 0) {
        if (!session.usedFirstPartyEmotes) session.usedFirstPartyEmotes = new Map<string, string>();
        if (!session.usedTwitchBadges) session.usedTwitchBadges = new Map<string, Set<string>>();
        extractUsedEmotesAndBadgesFromComments(result.backfillComments, undefined, session.usedFirstPartyEmotes, session.usedTwitchBadges);

        const includeCachedPreStream =
          mode === 'full' &&
          offsetToStart === 0 &&
          Array.isArray(session.preStreamSeedComments) &&
          session.preStreamSeedComments.length > 0;

        if (includeCachedPreStream) {
          writeJournalLines(session.preStreamSeedComments!);
        }

        const gapCount = writeJournalLines(result.backfillComments);
        addLog(`[Chat] Backfill appended ${gapCount} messages from VOD.`);

        // Immediately generate paired standalone VOD backfill chat JSON directly from in-memory backfill dataset
        try {
          const dateMatch = session.folderPath.match(/_(\d{4}-\d{2}-\d{2})_/);
          const dateStr = dateMatch ? dateMatch[1] : formatLocalDateYYYYMMDD();
          const vodGameName = gameName || session.currentGame;
          const cleanName = vodGameName ? vodGameName.replace(/[^a-z0-9]/gi, '_').toLowerCase() : '';
          const vodJsonOutputName = cleanName
            ? `${cleanName}_vod_backfill_${dateStr}.json`
            : `vod_broadcast_${dateStr}.json`;
          const vodOutChatPath = path.join(session.folderPath, vodJsonOutputName);

          const standaloneComments: any[] = [];
          if (includeCachedPreStream) {
            for (const preC of session.preStreamSeedComments!) {
              standaloneComments.push(JSON.parse(JSON.stringify(preC)));
            }
          }
          for (const c of result.backfillComments) {
            const streamTime = c.content_offset_seconds || 0;
            const newC = JSON.parse(JSON.stringify(c));
            const rel = Math.max(0, streamTime - offsetToStart);
            newC.content_offset_seconds = includeCachedPreStream ? Math.max(0.02, rel) : rel;
            standaloneComments.push(newC);
          }

          let standaloneDuration = 1;
          if (standaloneComments.length > 0) {
            const lastOffset = Math.ceil(standaloneComments[standaloneComments.length - 1].content_offset_seconds || 0);
            standaloneDuration = Math.max(1, lastOffset);
          }

          const standalonePayload = normalizeTwitchDownloaderSchema(
            {
              comments: standaloneComments,
              events: [],
            },
            {
              channelLogin,
              streamerId: session.twitchId,
              streamId: session.streamId || "",
              title: session.currentTitle || "",
              createdAt: session.startTime || new Date(broadcastStartMs).toISOString(),
              gameName: vodGameName || "",
              durationSec: standaloneDuration,
            }
          );

          await populateEmbeddedDataForChat(
            standalonePayload,
            standalonePayload.streamer.name,
            standalonePayload.streamer.id
          );

          await writeJsonAtomic(vodOutChatPath, standalonePayload);
          addLog(`[VOD Chat] Successfully generated standalone paired chat: ${vodJsonOutputName} (${standaloneComments.length} messages, duration: ${standaloneDuration}s, streamer.id: ${standalonePayload.streamer.id}).`);

          if (session.captureMode === 'chat_only') {
            const vodChatTaskId = `vod_chat_backfill_${session.streamId}_${Date.now()}`;
            updateTask(
              vodChatTaskId,
              `VOD Chat Backfill Complete (${vodGameName || 'Backfill'})`,
              `Saved standalone VOD chat (${standaloneComments.length.toLocaleString()} messages) to ${session.folderPath}`,
              "success",
              false,
              [
                { label: "Render Chat", value: "render_chat" },
                { label: "Open Folder", value: "open_folder" },
                { label: "Close", value: "dismiss" }
              ]
            );
            if (state.activeTasks[vodChatTaskId]) {
              state.activeTasks[vodChatTaskId].folderPath = session.folderPath;
              state.activeTasks[vodChatTaskId].channelLogin = channelLogin;
              state.activeTasks[vodChatTaskId].captureMode = 'chat_only';
            }

            const autoRender = state.config.channelAutoRender?.[channelLogin] ?? state.config.autoRenderChat ?? session.autoRenderChat ?? false;
            if (autoRender) {
              const resDim = getChatRenderDimensionsForGame(vodGameName, vodJsonOutputName);
              addLog(`[VOD Chat] Triggering automatic chat render for Chat-Only VOD backfill: ${vodJsonOutputName} (${resDim.width}x${resDim.height}${resDim.isCustomProfile ? ` via profile "${resDim.matchedProfile}"` : ''})`);
              startChatRenderMultiple(channelLogin, session.folderPath, [
                { filename: vodJsonOutputName, width: resDim.width, height: resDim.height }
              ]).catch(err => {
                addLog(`[VOD Chat Auto-Render Error] ${err.message}`);
              });
            }
          }
        } catch (standaloneErr: any) {
          addLog(`[VOD Chat] Non-fatal error creating standalone backfill chat JSON: ${standaloneErr.message}`);
        }
      } else {
        addLog(`[Chat] No VOD messages returned for backfill range.`);
      }
    } catch (err: any) {
      addLog(`[Chat] Non-fatal error backfilling chat: ${err.message}`);
    } finally {
      session.isAwaitingBackfillChoice = false;
      const liveCount = writeJournalLines(liveBuffer, broadcastStartMs);
      session.liveChatBuffer = [];
      addLog(`[Chat] Merged ${liveCount} live messages. Seamless chat active.`);
    }
  }

  /**
   * Immediately closes stale pre-sleep IRC & Hermes WebSockets so live chat reconnects
   * without waiting for a 90s heartbeat silence timeout.
   */
  export function forceReconnectLiveChat(channelLogin: string): void {
    const session = state.activeDownloadSessions[channelLogin];
    if (!session || session.isStopped || session.captureMode === 'video_only') return;

    if (session.chatHeartbeatInterval) {
      clearInterval(session.chatHeartbeatInterval);
      session.chatHeartbeatInterval = null;
    }

    if (session.chatWs) {
      addLog(`[Chat] Forcing immediate IRC & Hermes reconnect for @${channelLogin} after wake/downtime...`);
      try {
        session.chatWs.terminate();
      } catch {
        try {
          session.chatWs.close();
        } catch {}
      }
    }

    try {
      refreshLiveChatAuth(channelLogin);
    } catch {}
  }

  /**
   * Surgically fetches ONLY missing chat comments from Twitch's VOD GQL API for a downtime/sleep window
   * and appends deduplicated entries into the live `.comments.jsonl` journal, preserving 100% of
   * live-captured IRC messages, moderation states, and Hermes overlay events.
   */
  export function backfillChatGap(
    channelLogin: string,
    gapStartOffsetSec: number,
    gapEndOffsetSec: number,
    reasonLabel = "downtime"
  ): Promise<number> {
    const session = state.activeDownloadSessions[channelLogin];
    if (!session || session.captureMode === 'video_only') {
      return Promise.resolve(0);
    }

    const fetchStart = Math.max(0, Math.floor(gapStartOffsetSec) - 15);
    const fetchEnd = Math.max(fetchStart + 30, Math.ceil(gapEndOffsetSec) + 15);
    const folderPath = session.folderPath;
    const chatFilePath = session.chatFilePath;
    const prevPromise = session.activeChatBackfillPromise;

    const runGapFill = async (): Promise<number> => {
      if (prevPromise) {
        try {
          await prevPromise;
        } catch {}
      }

      const formatSec = (sec: number) => {
        const s = Math.max(0, Math.floor(sec));
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        return h > 0
          ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
          : `${m}:${String(r).padStart(2, '0')}`;
      };

      addLog(
        `[Chat Gap Fill] Scheduling surgical VOD chat recovery for @${channelLogin} (${formatSec(fetchStart)}–${formatSec(fetchEnd)}, reason: ${reasonLabel}). Preserving all live IRC & Hermes events...`
      );

      // Give Twitch's live VOD comment index a brief head start so messages up to wake time are indexed
      const sleepWait = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          timer.unref?.();
        });
      await sleepWait(30_000);

      const curSession = state.activeDownloadSessions[channelLogin];
      const existingIds = curSession?.chatExistingIds || new Set<string>();
      const journalPath = chatFilePath ? getCommentsJournalPath(chatFilePath) : null;

      // Hydrate existing IDs from journal on disk if set was empty
      if (existingIds.size === 0 && journalPath && fs.existsSync(journalPath)) {
        try {
          const raw = await fs.promises.readFile(journalPath, 'utf8');
          for (const line of raw.split(/\r?\n/)) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              if (obj && obj._id) existingIds.add(obj._id);
            } catch {}
          }
        } catch {}
      }

      let totalInserted = 0;
      const attemptGapQuery = async (attemptNum: number): Promise<{ fetched: number; inserted: number; maxOffsetSeen: number }> => {
        const res = await downloadVodChat(
          channelLogin,
          folderPath,
          true,
          chatFilePath || path.join(folderPath, 'chat.json'),
          fetchStart,
          false,
          curSession?.commentsWritten || 0,
          fetchEnd,
          existingIds
        );

        const comments = res?.backfillComments || [];
        let maxOffsetSeen = 0;
        let inserted = 0;
        let ndjson = "";

        if (comments.length > 0) {
          const liveSess = state.activeDownloadSessions[channelLogin];
          if (liveSess) {
            if (!liveSess.usedFirstPartyEmotes) liveSess.usedFirstPartyEmotes = new Map<string, string>();
            if (!liveSess.usedTwitchBadges) liveSess.usedTwitchBadges = new Map<string, Set<string>>();
            extractUsedEmotesAndBadgesFromComments(
              comments,
              undefined,
              liveSess.usedFirstPartyEmotes,
              liveSess.usedTwitchBadges
            );
          }

          for (const c of comments) {
            if (!c || !c._id) continue;
            const off = Number(c.content_offset_seconds || 0);
            if (off > maxOffsetSeen) maxOffsetSeen = off;
            if (existingIds.has(c._id)) continue;
            existingIds.add(c._id);
            ndjson += JSON.stringify(c) + "\n";
            inserted++;
          }

          if (ndjson) {
            if (liveSess?.chatStream && !liveSess.chatStream.destroyed && !liveSess.chatStream.writableEnded) {
              liveSess.chatStream.write(ndjson);
              liveSess.commentsWritten = (liveSess.commentsWritten || 0) + inserted;
            } else if (journalPath) {
              await fs.promises.appendFile(journalPath, ndjson, 'utf8').catch(() => {});
            }
          }
        }

        if (attemptNum === 1 && inserted > 0) {
          addLog(
            `[Chat Gap Fill] Pass 1 recovered ${inserted} missing chat message(s) for @${channelLogin} (max offset ${formatSec(maxOffsetSeen)}).`
          );
        }
        return { fetched: comments.length, inserted, maxOffsetSeen };
      };

      try {
        const pass1 = await attemptGapQuery(1);
        totalInserted += pass1.inserted;

        // If Twitch's live VOD chat index hadn't caught up to the end of the gap yet, retry once more after 45s
        const needsSecondPass =
          pass1.fetched === 0 || pass1.maxOffsetSeen < Math.max(fetchStart, gapEndOffsetSec - 20);
        if (needsSecondPass) {
          addLog(
            `[Chat Gap Fill] Twitch VOD chat index still catching up for @${channelLogin} (reached ${formatSec(pass1.maxOffsetSeen)} vs target ${formatSec(gapEndOffsetSec)}). Retrying in 45s...`
          );
          await sleepWait(45_000);
          const pass2 = await attemptGapQuery(2);
          totalInserted += pass2.inserted;
        }

        addLog(
          `[Chat Gap Fill] Complete for @${channelLogin}: merged ${totalInserted} missing VOD message(s) into live chat journal (${formatSec(fetchStart)}–${formatSec(fetchEnd)}; live IRC & Hermes events 100% preserved).`
        );
      } catch (err: any) {
        addLog(`[Chat Gap Fill] Warning: VOD chat gap recovery failed for @${channelLogin}: ${err?.message || err}`);
      }

      return totalInserted;
    };

    const promise = runGapFill();
    const voidPromise: Promise<void> = promise
      .then(() => undefined)
      .finally(() => {
        const liveSess = state.activeDownloadSessions[channelLogin];
        if (liveSess && liveSess.activeChatBackfillPromise === voidPromise) {
          liveSess.activeChatBackfillPromise = null;
        }
      });

    session.activeChatBackfillPromise = voidPromise;
    return promise;
  }

  export function abortAllChatProcesses() {
    for (const job of renderQueue) {
      cancelledRenderTaskIds.add(job.taskId);
      removeTask(job.taskId);
      job.resolve();
    }
    renderQueue.length = 0;
    for (const taskId of Object.keys(state.activeProcesses)) {
      abortChatProcess(taskId);
    }
    notifyHeavyJobIdle();
  }
