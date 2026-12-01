import { proto, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { MediaCache, DmMessageStore, config } from "@bot/core";
import { ViewOnceHandler } from "./viewOnceHandler.js";
import { getCachedRawMessage, getOwnerSelfJid, WhatsAppClient } from "../client.js";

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
      // 1. Look up in MediaCache (only accept if it has a real buffer or decryptable mediaKey)
      let cached = MediaCache.getViewOnce(targetMsgId);
      if (cached && !cached.mediaBuffer) {
        const rawMedia =
          cached.messagePayload?.message?.imageMessage ||
          cached.messagePayload?.message?.videoMessage ||
          cached.messagePayload?.message?.ptvMessage ||
          cached.messagePayload?.message?.audioMessage;
        if (!ViewOnceHandler.hasDecryptableMedia(rawMedia)) {
          MediaCache.deleteViewOnce(targetMsgId);
          cached = undefined;
        }
      }

      // 2. Fallback: check DmMessageStore if MediaCache didn't have it
      if (!cached) {
        const dmMsg = DmMessageStore.get(targetMsgId);
        if (dmMsg?.rawMessage) {
          const extracted =
            ViewOnceHandler.extractViewOnce(dmMsg.rawMessage) ||
            ViewOnceHandler.extractQuotedMedia(dmMsg.rawMessage.message);
          if (extracted && ViewOnceHandler.hasDecryptableMedia(extracted.rawMedia)) {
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

      // 3. Fallback: check the 3,000-message persistent raw Signal retry cache (covers group View-Once too!)
      if (!cached) {
        const rawMsg = getCachedRawMessage(targetMsgId);
        if (rawMsg) {
          const extracted =
            ViewOnceHandler.extractViewOnce({ key, message: rawMsg } as WAMessage) ||
            ViewOnceHandler.extractQuotedMedia(rawMsg);
          if (extracted && ViewOnceHandler.hasDecryptableMedia(extracted.rawMedia)) {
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

      const ownerSelfJid = getOwnerSelfJid(sock);

      if (cached) {
        const targetPrivateJid = isFromMe
          ? ownerSelfJid
          : (reactorJid.includes("@") ? reactorJid.split(":")[0] : reactorJid);

        console.log(
          `[Reaction] ❤️ Heart reaction on View-Once ${targetMsgId}. Delivering secretly to private chat ${targetPrivateJid}...`
        );

        const success = await ViewOnceHandler.deliverViewOnceToPrivate(
          sock,
          cached,
          targetPrivateJid
        );

        if (success) {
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
      } else if (ViewOnceHandler.wasReceivedAsStub(targetMsgId) && isFromMe && ownerSelfJid) {
        // WhatsApp server withheld View-Once keys because the session was paired as Chrome Web
        const profile = WhatsAppClient.getInstance().pairedProfile;
        console.warn(
          `[Reaction] View-Once ${targetMsgId} arrived as a server-withheld stub (pairedProfile=${profile}).`
        );
        try {
          await sock.sendMessage(ownerSelfJid, {
            text:
              `⚠️ *[${config.botName}] WhatsApp Blocked View-Once Keys on This Session*\n\n` +
              `WhatsApp withheld the media encryption key for that View-Once message because this bot was previously linked as a *Chrome Web* browser.\n\n` +
              `✅ *How to fix it permanently (takes 15 seconds):*\n` +
              `1. Open your Dashboard → *Saved View-Once* (or *Connected Numbers*)\n` +
              `2. Click *"Re-Link as Android Companion"*\n` +
              `3. Enter the new 8-digit pairing code in WhatsApp → Linked Devices.\n\n` +
              `_Your Dashboard data, saved PFPs, and settings will NOT be deleted._`,
          });
        } catch (_) {}
      } else {
        console.log(
          `[Reaction] Target message ${targetMsgId} not found in View-Once or DM store.`
        );
      }
    }
  }
}
