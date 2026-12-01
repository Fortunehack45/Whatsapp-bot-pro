import { proto, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { MediaCache, DmMessageStore, config } from "@bot/core";
import { ViewOnceHandler } from "./viewOnceHandler.js";
import { getCachedRawMessage } from "../client.js";

const HEART_EMOJIS = ["❤️", "❤", "💖", "💕", "💗", "💓", "💘", "😍", "✨", "🔥", "👀", "💾", "📌"];
const recentReactions = new Map<string, number>();

export class ReactionHandler {
  /**
   * Handle incoming reaction messages from messages.upsert
   */
  public static async handleReaction(sock: WASocket, msg: WAMessage) {
    const reaction = msg.message?.reactionMessage;
    if (!reaction || !reaction.key || !reaction.key.id) return;

    await this.processReaction(
      sock,
      reaction.key,
      (reaction.text || "").trim(),
      msg.key.fromMe || false,
      msg.key.participant || msg.key.remoteJid || ""
    );
  }

  /**
   * Handle direct reaction events from sock.ev.on("messages.reaction")
   * NOTE: In Baileys, `key` is the TARGET message key (e.g. the View-Once sent by another person),
   * while `reaction.key` is the REACTION's own key (where `reaction.key.fromMe` indicates who reacted!).
   */
  public static async handleDirectReaction(
    sock: WASocket,
    key: proto.IMessageKey,
    reaction: proto.IReaction
  ) {
    if (!key?.id) return;

    const emoji = (reaction.text || "").trim();
    const isFromMe = reaction.key?.fromMe ?? false;
    const reactorJid =
      reaction.key?.participant ||
      reaction.key?.remoteJid ||
      (reaction as any).sender ||
      key.participant ||
      key.remoteJid ||
      "";

    await this.processReaction(sock, key, emoji, isFromMe, reactorJid);
  }

  /**
   * Core reaction processor
   */
  private static async processReaction(
    sock: WASocket,
    key: proto.IMessageKey,
    emoji: string,
    isFromMe: boolean,
    reactorJid: string
  ) {
    if (!emoji || !key.id) return;

    const targetMsgId = key.id;

    // Deduplicate when Baileys emits both messages.reaction and messages.upsert for the same reaction
    const dedupKey = `${targetMsgId}:${emoji}:${isFromMe}`;
    const lastSeen = recentReactions.get(dedupKey);
    if (lastSeen && Date.now() - lastSeen < 5000) {
      return;
    }
    recentReactions.set(dedupKey, Date.now());
    if (recentReactions.size > 500) {
      const oldest = recentReactions.keys().next().value;
      if (oldest) recentReactions.delete(oldest);
    }

    console.log(
      `[Reaction] Emoji '${emoji}' on message ${targetMsgId} by ${reactorJid} (fromMe: ${isFromMe})`
    );

    // Check if reacted with a Heart/Love emoji
    if (HEART_EMOJIS.includes(emoji)) {
      // 1. Look up in MediaCache
      let cached = MediaCache.getViewOnce(targetMsgId);

      // 2. Fallback: check DmMessageStore if MediaCache didn't have it
      if (!cached) {
        const dmMsg = DmMessageStore.get(targetMsgId);
        if (dmMsg?.rawMessage) {
          const extracted =
            ViewOnceHandler.extractViewOnce(dmMsg.rawMessage) ||
            ViewOnceHandler.extractQuotedMedia(dmMsg.rawMessage.message);
          if (extracted) {
            cached = {
              id: targetMsgId,
              senderJid: dmMsg.senderJid,
              fromChatJid: dmMsg.chatJid,
              timestamp: dmMsg.timestamp,
              messagePayload: {
                key: { id: targetMsgId, remoteJid: dmMsg.chatJid },
                message: extracted.innerPayload,
              },
              mediaType: extracted.mediaType,
              caption: extracted.caption,
            };
            MediaCache.setViewOnce(cached);
          }
        }
      }

      // 3. Fallback: check the 3,000-message raw Signal retry cache (covers group View-Once too!)
      if (!cached) {
        const rawMsg = getCachedRawMessage(targetMsgId);
        if (rawMsg) {
          const extracted =
            ViewOnceHandler.extractViewOnce({ key, message: rawMsg } as WAMessage) ||
            ViewOnceHandler.extractQuotedMedia(rawMsg);
          if (extracted) {
            cached = {
              id: targetMsgId,
              senderJid: key.participant || key.remoteJid || reactorJid,
              fromChatJid: key.remoteJid || "",
              timestamp: Date.now(),
              messagePayload: {
                key,
                message: extracted.innerPayload,
              },
              mediaType: extracted.mediaType,
              caption: extracted.caption,
            };
            MediaCache.setViewOnce(cached);
          }
        }
      }

      if (cached) {
        // Resolve private chat of the user who reacted
        // If bot owner reacted: deliver to their personal "Message yourself" chat
        // If another user reacted: deliver to their 1-on-1 private DM
        const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
        const ownerLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
        const ownerPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";

        const targetPrivateJid = isFromMe
          ? (ownerPhoneJid || ownerLid)
          : (reactorJid.includes("@") ? reactorJid.split(":")[0].split("@")[0] + "@s.whatsapp.net" : reactorJid);

        console.log(
          `[Reaction] ❤️ Heart reaction on View-Once ${targetMsgId}. Delivering secretly to private chat ${targetPrivateJid}...`
        );

        const success = await ViewOnceHandler.deliverViewOnceToPrivate(
          sock,
          cached,
          targetPrivateJid
        );

        if (success) {
          // Send acknowledgement reaction on the reacted message
          try {
            if (key.remoteJid) {
              await sock.sendMessage(key.remoteJid, {
                react: {
                  text: "✨",
                  key,
                },
              });
            }
          } catch (_) {}

          // If reacted in a group chat, notify the user discreetly to check their private DM
          if (key.remoteJid?.endsWith("@g.us")) {
            const userPhone = targetPrivateJid.split("@")[0];
            try {
              await sock.sendMessage(key.remoteJid, {
                text: `🔒 @${userPhone} View-Once media decrypted & sent to your private chat!`,
                mentions: [targetPrivateJid],
              });
            } catch (_) {}
          }
        }
      } else {
        console.log(
          `[Reaction] Target message ${targetMsgId} not found in View-Once or DM store.`
        );
      }
    }
  }
}
