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

export interface ExtractedViewOnceMedia {
  mediaType: "image" | "video" | "audio";
  innerPayload: any;
  caption: string;
  rawMedia: any;
}

export class ViewOnceHandler {
  /**
   * Helper to download media buffer directly using stream or reuploadRequest fallback
   */
  private static async downloadBuffer(
    rawMedia: any,
    mediaType: "image" | "video" | "audio",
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
   * Unwrap all container layers (deviceSentMessage, ephemeralMessage, viewOnce*, futureProof, etc.)
   */
  private static unwrapLayers(rawMsg: any): { inner: any; isViewOnce: boolean } {
    let m: any = rawMsg;
    let isViewOnce = false;

    for (let i = 0; i < 12; i++) {
      if (!m || typeof m !== "object") break;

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
      if (m.editedMessage?.message) {
        m = m.editedMessage.message;
        continue;
      }
      if (m.associatedChildMessage?.message) {
        m = m.associatedChildMessage.message;
        continue;
      }
      if (m.groupStatusMessage?.message) {
        m = m.groupStatusMessage.message;
        continue;
      }
      if (m.futureProofMessage?.message) {
        m = m.futureProofMessage.message;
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

    return { inner: m, isViewOnce };
  }

  /**
   * Deeply unwrap WhatsApp messages to find view-once content across all layers
   */
  public static extractViewOnce(msg: WAMessage): ExtractedViewOnceMedia | null {
    if (!msg.message) return null;

    const { inner: m, isViewOnce: wrappedAsViewOnce } = this.unwrapLayers(msg.message);
    if (!m) return null;

    let isViewOnce = wrappedAsViewOnce;
    if (m.imageMessage?.viewOnce) isViewOnce = true;
    if (m.videoMessage?.viewOnce) isViewOnce = true;
    if (m.audioMessage?.viewOnce) isViewOnce = true;
    if (m.ptvMessage?.viewOnce) isViewOnce = true;

    if (!isViewOnce) return null;

    if (m.imageMessage) {
      return {
        mediaType: "image",
        innerPayload: { imageMessage: m.imageMessage },
        caption: m.imageMessage.caption || "",
        rawMedia: m.imageMessage,
      };
    }

    if (m.videoMessage || m.ptvMessage) {
      const vid = m.videoMessage || m.ptvMessage;
      return {
        mediaType: "video",
        innerPayload: { videoMessage: vid },
        caption: vid.caption || "",
        rawMedia: vid,
      };
    }

    if (m.audioMessage) {
      return {
        mediaType: "audio",
        innerPayload: { audioMessage: m.audioMessage },
        caption: "View-Once Voice Note",
        rawMedia: m.audioMessage,
      };
    }

    return null;
  }

  /**
   * Extract media from a quoted message for `.save` even if WhatsApp stripped `viewOnce: true`
   */
  public static extractQuotedMedia(quotedMessage: any): ExtractedViewOnceMedia | null {
    if (!quotedMessage) return null;
    const { inner: m } = this.unwrapLayers(quotedMessage);
    if (!m) return null;

    if (m.imageMessage) {
      return {
        mediaType: "image",
        innerPayload: { imageMessage: m.imageMessage },
        caption: m.imageMessage.caption || "",
        rawMedia: m.imageMessage,
      };
    }
    if (m.videoMessage || m.ptvMessage) {
      const vid = m.videoMessage || m.ptvMessage;
      return {
        mediaType: "video",
        innerPayload: { videoMessage: vid },
        caption: vid.caption || "",
        rawMedia: vid,
      };
    }
    if (m.audioMessage) {
      return {
        mediaType: "audio",
        innerPayload: { audioMessage: m.audioMessage },
        caption: "Voice Note",
        rawMedia: m.audioMessage,
      };
    }
    return null;
  }

  /**
   * Inspect, decrypt, save to Dashboard View-Once Vault, and deliver to personal self-chat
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

    const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
    const selfPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";
    const selfLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
    const selfJid = selfPhoneJid || selfLid;

    // Pre-decrypt media immediately upon arrival before WhatsApp media tokens expire
    this.downloadBuffer(rawMedia, mediaType, normalizedMsg, sock)
      .then(async (buf) => {
        if (!buf) {
          console.warn(`[ViewOnce] Could not pre-download buffer for ${msg.key.id}`);
          return;
        }
        cachedEntry.mediaBuffer = buf;
        MediaCache.saveBuffer(msg.key.id!, buf);
        console.log(
          `[ViewOnce] ✅ Pre-cached ${mediaType} buffer for ${msg.key.id} (${buf.length} bytes)`
        );

        // 1. Always save decrypted View-Once straight into the Dashboard View-Once section!
        try {
          if (ownerPhone) {
            await FirebaseBotService.saveViewOnceMedia(ownerPhone, {
              id: msg.key.id!,
              senderJid,
              senderNumber: senderJid.split("@")[0].split(":")[0],
              fromChatJid,
              mediaType,
              mediaBase64: buf.toString("base64"),
              caption: caption || "",
              timestamp: cachedEntry.timestamp,
            });
            console.log(`[ViewOnce] 💾 Saved View-Once ${msg.key.id} to Dashboard Vault!`);
          }
        } catch (dbErr: any) {
          console.warn(`[ViewOnce] Dashboard save warning:`, dbErr?.message);
        }

        // 2. Auto-save: Deliver straight to user's personal "Message yourself" chat!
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
   * Decrypt, backup to Dashboard View-Once Vault, and deliver privately to personal chat
   */
  public static async deliverViewOnceToPrivate(
    sock: WASocket,
    cached: CachedViewOnce,
    recipientJid?: string
  ): Promise<boolean> {
    try {
      const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
      const selfPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";
      const selfLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
      const defaultSelfJid = selfPhoneJid || selfLid;

      const targetJid = recipientJid || defaultSelfJid;
      if (!targetJid) {
        console.error("[ViewOnce] No personal user JID resolved to deliver view-once!");
        return false;
      }

      if (targetJid.includes("@g.us")) {
        console.error("[ViewOnce] Refusing to send view-once to a group chat:", targetJid);
        return false;
      }

      let buffer = cached.mediaBuffer;
      if (!buffer) {
        const rawMedia =
          cached.messagePayload?.message?.imageMessage ||
          cached.messagePayload?.message?.videoMessage ||
          cached.messagePayload?.message?.audioMessage;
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

      // Ensure it is saved in the Dashboard View-Once section too
      try {
        if (ownerPhone) {
          await FirebaseBotService.saveViewOnceMedia(ownerPhone, {
            id: cached.id,
            senderJid: cached.senderJid,
            senderNumber: cached.senderJid.split("@")[0].split(":")[0],
            fromChatJid: cached.fromChatJid,
            mediaType: cached.mediaType,
            mediaBase64: buffer.toString("base64"),
            caption: cached.caption || "",
            timestamp: cached.timestamp,
          });
        }
      } catch (_) {}

      const senderNumber = cached.senderJid.split("@")[0].split(":")[0];
      const captionText =
        `🔓 *[${config.botName}] View-Once Saved Privately*\n\n` +
        `👤 *Sender:* @${senderNumber}\n` +
        `📅 *Time:* ${new Date(cached.timestamp).toLocaleTimeString()}\n` +
        (cached.caption ? `💬 *Caption:* ${cached.caption}\n` : "") +
        `\n_Also backed up in your Dashboard → Saved View-Once._`;

      let sentMsg: any;
      if (cached.mediaType === "image") {
        sentMsg = await sock.sendMessage(targetJid, {
          image: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      } else if (cached.mediaType === "video") {
        sentMsg = await sock.sendMessage(targetJid, {
          video: buffer,
          caption: captionText,
          mentions: [cached.senderJid],
        });
      } else {
        sentMsg = await sock.sendMessage(targetJid, {
          audio: buffer,
          mimetype: "audio/ogg; codecs=opus",
          ptt: true,
        });
        await sock.sendMessage(targetJid, {
          text: captionText,
          mentions: [cached.senderJid],
        });
      }

      if (sentMsg?.key?.id && sentMsg?.message) {
        cacheMessageForRetry(sentMsg.key.id, sentMsg.message);
      }

      console.log(
        `[ViewOnce] ✅ Delivered decrypted ${cached.mediaType} ${cached.id} privately to ${targetJid}`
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
