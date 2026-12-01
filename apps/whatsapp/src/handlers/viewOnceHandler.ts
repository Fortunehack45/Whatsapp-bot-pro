import {
  downloadContentFromMessage,
  downloadMediaMessage,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { MediaCache, CachedViewOnce, config, FirebaseBotService } from "@bot/core";
import { cacheMessageForRetry } from "../client.js";

const silentLogger = pino({ level: "silent" });
const inFlightViewOnce = new Set<string>();

export class ViewOnceHandler {
  /**
   * Helper to download media buffer directly using stream or reuploadRequest fallback
   */
  private static async downloadBuffer(
    rawMedia: any,
    mediaType: "image" | "video",
    fallbackMsg: any,
    sock: WASocket
  ): Promise<Buffer | null> {
    // 1. Try direct stream download from media keys
    try {
      if (rawMedia && (rawMedia.mediaKey || rawMedia.directPath || rawMedia.url)) {
        const stream = await downloadContentFromMessage(rawMedia, mediaType);
        const chunks: Buffer[] = [];
        for await (const chunk of stream) {
          chunks.push(chunk);
        }
        const fullBuffer = Buffer.concat(chunks);
        if (fullBuffer.length > 0) {
          return fullBuffer;
        }
      }
    } catch (e: any) {
      console.warn(`[ViewOnce] Direct stream download attempt notice:`, e?.message || e);
    }

    // 2. Fallback to downloadMediaMessage with updateMediaMessage re-request
    try {
      const ctx = sock.updateMediaMessage
        ? {
            logger: silentLogger as any,
            reuploadRequest: (m: any) => sock.updateMediaMessage(m),
          }
        : undefined;
      const buf = await downloadMediaMessage(fallbackMsg, "buffer", {}, ctx);
      return buf as Buffer;
    } catch (e: any) {
      console.warn(`[ViewOnce] downloadMediaMessage fallback notice:`, e?.message || e);
    }

    return null;
  }

  /**
   * Deeply unwrap WhatsApp messages to find view-once content across all layers
   */
  public static extractViewOnce(msg: WAMessage): {
    mediaType: "image" | "video";
    innerPayload: any; // { imageMessage: ... } or { videoMessage: ... }
    caption: string;
    rawMedia: any;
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
        rawMedia: m.imageMessage,
      };
    }

    if (m.videoMessage) {
      return {
        mediaType: "video",
        innerPayload: { videoMessage: m.videoMessage },
        caption: m.videoMessage.caption || "",
        rawMedia: m.videoMessage,
      };
    }

    return null;
  }

  /**
   * Inspect and cache incoming view-once messages
   */
  public static handleIncomingMessage(sock: WASocket, msg: WAMessage) {
    if (!msg.message || !msg.key.id) return;

    // Deduplicate so the same View-Once is never double-processed or double-delivered
    if (inFlightViewOnce.has(msg.key.id) || MediaCache.getViewOnce(msg.key.id)?.mediaBuffer) {
      return;
    }

    const extracted = this.extractViewOnce(msg);
    if (!extracted) return;

    inFlightViewOnce.add(msg.key.id);

    const { mediaType, innerPayload, caption, rawMedia } = extracted;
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
    // Prefer @s.whatsapp.net over @lid to prevent Signal session "Waiting for this message" delays
    const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
    const selfLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
    const selfPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";
    const selfJid = selfPhoneJid || selfLid;

    // Pre-decrypt media immediately before tokens expire
    this.downloadBuffer(rawMedia, mediaType, normalizedMsg, sock)
      .then(async (buf) => {
        if (!buf) return;
        cachedEntry.mediaBuffer = buf;
        MediaCache.saveBuffer(msg.key.id!, buf);
        console.log(
          `[ViewOnce] ✅ Successfully pre-cached ${mediaType} buffer for ${msg.key.id} (${buf.length} bytes)`
        );

        // Backup to Firebase under the active WhatsApp number
        try {
          if (ownerPhone) {
            await FirebaseBotService.recordDeletedMessage(ownerPhone, {
              id: msg.key.id!,
              senderJid,
              senderNumber: senderJid.split("@")[0].split(":")[0],
              chatJid: fromChatJid,
              timestamp: Date.now(),
              mediaType,
              mediaBase64: buf.toString("base64"),
              caption: caption || `View-Once ${mediaType}`,
            });
          }
        } catch (_) {}

        // Auto-save: Deliver straight to user's personal "Message yourself" chat!
        if (config.waAutoSaveViewOnce && selfJid) {
          await this.deliverViewOnceToPrivate(sock, cachedEntry, selfJid);
        }
      })
      .catch((err) => {
        console.warn(`[ViewOnce] Pre-cache download warning for ${msg.key.id}:`, err.message);
      })
      .finally(() => {
        inFlightViewOnce.delete(msg.key.id!);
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
      const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
      const selfLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
      const selfPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";
      const defaultSelfJid = selfPhoneJid || selfLid;

      // If a specific recipientJid was provided, use it!
      let targetJid = recipientJid || defaultSelfJid;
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
        const rawMedia =
          cached.messagePayload?.message?.imageMessage ||
          cached.messagePayload?.message?.videoMessage;
        const downloaded = await this.downloadBuffer(
          rawMedia,
          cached.mediaType,
          cached.messagePayload,
          sock
        );
        if (downloaded) {
          buffer = downloaded;
          cached.mediaBuffer = buffer;
          MediaCache.saveBuffer(cached.id, buffer);
        }
      }

      if (!buffer) {
        console.error(`[ViewOnce] Media buffer unavailable for ${cached.id}`);
        return false;
      }

      const senderNumber = cached.senderJid.split("@")[0].split(":")[0];
      const captionText =
        `🔓 *[${config.botName}] View-Once Saved Privately*\n\n` +
        `👤 *Sender:* @${senderNumber}\n` +
        `📅 *Time:* ${new Date(cached.timestamp).toLocaleTimeString()}\n` +
        (cached.caption ? `💬 *Caption:* ${cached.caption}\n` : "") +
        `\n_Delivered securely to your private chat._`;

      let sentMsg: any;
      if (cached.mediaType === "image") {
        sentMsg = await sock.sendMessage(targetJid, {
          image: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      } else {
        sentMsg = await sock.sendMessage(targetJid, {
          video: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      }

      // Cache sent message in Signal retry store to prevent "Waiting for this message"
      if (sentMsg?.key?.id && sentMsg?.message) {
        cacheMessageForRetry(sentMsg.key.id, sentMsg.message);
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
