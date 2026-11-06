import { downloadMediaMessage, WAMessage, WASocket } from "@whiskeysockets/baileys";
import { MediaCache, CachedViewOnce, config } from "@bot/core";

export class ViewOnceHandler {
  /**
   * Deeply unwrap WhatsApp messages to find view-once content across all layers
   */
  public static extractViewOnce(msg: WAMessage): {
    mediaType: "image" | "video";
    innerPayload: any; // { imageMessage: ... } or { videoMessage: ... }
    caption: string;
  } | null {
    if (!msg.message) return null;

    let m: any = msg.message;
    let isViewOnce = false;

    // Loop through up to 10 wrapper layers (deviceSentMessage, ephemeralMessage, viewOnceMessage, etc.)
    for (let i = 0; i < 10; i++) {
      if (!m) break;

      if (m.deviceSentMessage?.message) {
        m = m.deviceSentMessage.message;
        continue;
      }
      if (m.ephemeralMessage?.message) {
        m = m.ephemeralMessage.message;
        continue;
      }
      if (m.documentWithCaptionMessage?.message) {
        m = m.documentWithCaptionMessage.message;
        continue;
      }
      if (m.viewOnceMessage?.message) {
        isViewOnce = true;
        m = m.viewOnceMessage.message;
        continue;
      }
      if (m.viewOnceMessageV2?.message) {
        isViewOnce = true;
        m = m.viewOnceMessageV2.message;
        continue;
      }
      if (m.viewOnceMessageV2Extension?.message) {
        isViewOnce = true;
        m = m.viewOnceMessageV2Extension.message;
        continue;
      }
      break;
    }

    if (!m) return null;

    if (m.imageMessage?.viewOnce) isViewOnce = true;
    if (m.videoMessage?.viewOnce) isViewOnce = true;

    if (!isViewOnce) return null;

    if (m.imageMessage) {
      return {
        mediaType: "image",
        innerPayload: { imageMessage: m.imageMessage },
        caption: m.imageMessage.caption || "",
      };
    }

    if (m.videoMessage) {
      return {
        mediaType: "video",
        innerPayload: { videoMessage: m.videoMessage },
        caption: m.videoMessage.caption || "",
      };
    }

    return null;
  }

  /**
   * Inspect and cache incoming view-once messages
   */
  public static handleIncomingMessage(sock: WASocket, msg: WAMessage) {
    if (!msg.message || !msg.key.id) return;

    const extracted = this.extractViewOnce(msg);
    if (!extracted) return;

    const { mediaType, innerPayload, caption } = extracted;
    const senderJid = msg.key.participant || msg.key.remoteJid || "";
    const fromChatJid = msg.key.remoteJid || "";

    console.log(
      `[ViewOnce] 📸 Intercepted View-Once ${mediaType} (ID: ${msg.key.id}) in ${fromChatJid} from ${senderJid}`
    );

    // Create normalized message with the unwrapped inner payload for downloadMediaMessage
    const normalizedMsg: any = {
      key: msg.key,
      message: innerPayload,
    };

    const cachedEntry: CachedViewOnce = {
      id: msg.key.id,
      senderJid,
      fromChatJid,
      timestamp: Date.now(),
      messagePayload: normalizedMsg,
      mediaType,
      caption,
    };

    MediaCache.setViewOnce(cachedEntry);

    // User's personal chat with themselves ("Message yourself")
    const selfJid = sock.user?.id
      ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
      : (config.waOwnerNumber ? config.waOwnerNumber + "@s.whatsapp.net" : "");

    // Pre-decrypt media immediately before tokens expire
    downloadMediaMessage(normalizedMsg, "buffer", {})
      .then(async (buf) => {
        const buffer = buf as Buffer;
        cachedEntry.mediaBuffer = buffer;
        MediaCache.saveBuffer(msg.key.id!, buffer);
        console.log(
          `[ViewOnce] ✅ Successfully pre-cached ${mediaType} buffer for ${msg.key.id} (${buffer.length} bytes)`
        );

        // Auto-save: Deliver straight to user's personal "Message yourself" chat!
        if (config.waAutoSaveViewOnce && selfJid) {
          await this.deliverViewOnceToPrivate(sock, cachedEntry, selfJid);
        }
      })
      .catch((err) => {
        console.warn(`[ViewOnce] Pre-cache download warning for ${msg.key.id}:`, err.message);
      });
  }

  /**
   * Decrypt and deliver the view-once media privately to the user's personal chat
   */
  public static async deliverViewOnceToPrivate(
    sock: WASocket,
    cached: CachedViewOnce,
    recipientJid?: string
  ): Promise<boolean> {
    try {
      const ownerJid = sock.user?.id
        ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
        : (config.waOwnerNumber ? config.waOwnerNumber + "@s.whatsapp.net" : "");

      // If a specific recipientJid was provided (the user requesting the save), use it!
      // Otherwise default to the bot owner's personal chat
      let targetJid = recipientJid || ownerJid;
      if (!targetJid) {
        console.error("[ViewOnce] No personal user JID resolved to deliver view-once!");
        return false;
      }

      // Strictly refuse to send view-once to a group chat
      if (targetJid.includes("@g.us")) {
        console.error("[ViewOnce] Refusing to send view-once to a group chat:", targetJid);
        return false;
      }

      let buffer = cached.mediaBuffer;
      if (!buffer) {
        buffer = (await downloadMediaMessage(
          cached.messagePayload,
          "buffer",
          {}
        )) as Buffer;
        cached.mediaBuffer = buffer;
        MediaCache.saveBuffer(cached.id, buffer);
      }

      const senderNumber = cached.senderJid.split("@")[0].split(":")[0];
      const captionText =
        `🔓 *[${config.botName}] View-Once Saved Privately*\n\n` +
        `👤 *Sender:* @${senderNumber}\n` +
        `📅 *Time:* ${new Date(cached.timestamp).toLocaleTimeString()}\n` +
        (cached.caption ? `💬 *Caption:* ${cached.caption}\n` : "") +
        `\n_Delivered securely to your private chat._`;

      if (cached.mediaType === "image") {
        await sock.sendMessage(targetJid, {
          image: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      } else {
        await sock.sendMessage(targetJid, {
          video: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      }

      console.log(
        `[ViewOnce] Successfully delivered decrypted media ${cached.id} secretly to private chat ${targetJid}`
      );
      return true;
    } catch (error: any) {
      console.error(
        `[ViewOnce] Failed to decrypt and deliver view-once ${cached.id}:`,
        error.message
      );
      return false;
    }
  }
}
