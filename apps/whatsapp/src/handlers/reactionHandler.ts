import { WAMessage, WASocket } from "@whiskeysockets/baileys";
import { MediaCache, DmMessageStore, config } from "@bot/core";
import { ViewOnceHandler } from "./viewOnceHandler.js";

const HEART_EMOJIS = ["❤️", "❤", "💖", "💕", "💗", "💓", "💘", "😍", "✨", "🔥"];

export class ReactionHandler {
  /**
   * Handle incoming reaction messages
   */
  public static async handleReaction(sock: WASocket, msg: WAMessage) {
    const reaction = msg.message?.reactionMessage;
    if (!reaction || !reaction.key || !reaction.key.id) return;

    const emoji = (reaction.text || "").trim();
    const targetMsgId = reaction.key.id;
    const isFromMe = msg.key.fromMe || false;
    const reactorJid = msg.key.participant || msg.key.remoteJid || "";

    if (!emoji) return;

    console.log(
      `[Reaction] Emoji '${emoji}' reacted to message ${targetMsgId} by ${reactorJid} (fromMe: ${isFromMe})`
    );

    // Check if reacted with a Heart/Love emoji
    if (HEART_EMOJIS.includes(emoji)) {
      // 1. Look up in MediaCache
      let cached = MediaCache.getViewOnce(targetMsgId);

      // 2. Fallback: check DmMessageStore if MediaCache didn't have it
      if (!cached) {
        const dmMsg = DmMessageStore.get(targetMsgId);
        if (dmMsg?.rawMessage) {
          const extracted = ViewOnceHandler.extractViewOnce(dmMsg.rawMessage);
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

      if (cached) {
        // Resolve the private chat of the user who reacted
        const ownerJid = sock.user?.id
          ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
          : (config.waOwnerNumber ? config.waOwnerNumber + "@s.whatsapp.net" : "");

        const targetPrivateJid = isFromMe
          ? ownerJid
          : (reactorJid.includes("@") ? reactorJid.split(":")[0].split("@")[0] + "@s.whatsapp.net" : reactorJid);

        console.log(
          `[Reaction] Heart reaction on View-Once ${targetMsgId}. Delivering to private chat ${targetPrivateJid}...`
        );

        const success = await ViewOnceHandler.deliverViewOnceToPrivate(
          sock,
          cached,
          targetPrivateJid
        );

        if (success) {
          // Send acknowledgement reaction on the reacted message
          try {
            await sock.sendMessage(msg.key.remoteJid!, {
              react: {
                text: "✨",
                key: reaction.key,
              },
            });
          } catch (_) {}

          // If reacted in a group chat, notify the user discreetly to check their private DM
          if (msg.key.remoteJid?.endsWith("@g.us")) {
            const userPhone = targetPrivateJid.split("@")[0];
            try {
              await sock.sendMessage(msg.key.remoteJid, {
                text: `🔒 @${userPhone} View-Once media sent to your private chat!`,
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
