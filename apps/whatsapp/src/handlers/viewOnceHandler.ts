import {
  downloadContentFromMessage,
  downloadMediaMessage,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { MediaCache, CachedViewOnce, config, FirebaseBotService } from "@bot/core";
import { cacheMessageForRetry, getOwnerSelfJid } from "../client.js";

const silentLogger = pino({ level: "silent" });
const inFlightViewOnce = new Set<string>();
const viewOnceStubs = new Map<string, { chatJid: string; senderJid: string; timestamp: number }>();

export interface ExtractedViewOnceMedia {
  mediaType: "image" | "video" | "audio";
  innerPayload: any;
  caption: string;
  rawMedia: any;
}

export class ViewOnceHandler {
  /**
   * Convert any Buffer / Uint8Array / serialized JSON object / base64 string into a real Buffer
   */
  public static toBinaryBuffer(val: any): Buffer | null {
    if (!val) return null;
    if (Buffer.isBuffer(val)) return val.length > 0 ? val : null;
    if (val instanceof Uint8Array) return val.length > 0 ? Buffer.from(val) : null;
    if (typeof val === "string" && val.length > 0) {
      const buf = Buffer.from(val, "base64");
      return buf.length > 0 ? buf : null;
    }
    if (typeof val === "object") {
      if (val.type === "Buffer" && Array.isArray(val.data)) {
        const buf = Buffer.from(val.data);
        return buf.length > 0 ? buf : null;
      }
      if (val.__omniBuf === true && typeof val.data === "string") {
        const buf = Buffer.from(val.data, "base64");
        return buf.length > 0 ? buf : null;
      }
      const numericKeys = Object.keys(val).filter((k) => /^\d+$/.test(k));
      if (numericKeys.length > 0) {
        numericKeys.sort((a, b) => Number(a) - Number(b));
        const bytes = numericKeys.map((k) => Number(val[k]) & 0xff);
        return bytes.length > 0 ? Buffer.from(bytes) : null;
      }
    }
    return null;
  }

  /**
   * Return an immutable clone of rawMedia with binary fields restored as real Buffers
   */
  public static normalizeMediaObject(rawMedia: any): any {
    if (!rawMedia || typeof rawMedia !== "object") return rawMedia;
    const cloned: any = { ...rawMedia };
    const mediaKey = this.toBinaryBuffer(rawMedia.mediaKey);
    if (mediaKey) cloned.mediaKey = mediaKey;
    const fileSha256 = this.toBinaryBuffer(rawMedia.fileSha256);
    if (fileSha256) cloned.fileSha256 = fileSha256;
    const fileEncSha256 = this.toBinaryBuffer(rawMedia.fileEncSha256);
    if (fileEncSha256) cloned.fileEncSha256 = fileEncSha256;
    return cloned;
  }

  /**
   * Verify whether a media payload actually carries a cryptographic mediaKey and download path.
   * WhatsApp strips mediaKey from quoted View-Once replies and Web-Chrome stubs.
   */
  public static hasDecryptableMedia(rawMedia: any): boolean {
    if (!rawMedia || typeof rawMedia !== "object") return false;
    const keyBuf = this.toBinaryBuffer(rawMedia.mediaKey);
    const hasPath = Boolean(rawMedia.directPath || rawMedia.url);
    return Boolean(keyBuf && keyBuf.length >= 16 && hasPath);
  }

  /**
   * Track when WhatsApp delivered a stripped `<unavailable type="view_once"/>` stub
   * (happens when the linked device was paired as Web Chrome instead of Android Companion).
   */
  public static trackViewOnceStub(id: string, chatJid: string, senderJid: string) {
    if (!id) return;
    viewOnceStubs.set(id, { chatJid, senderJid, timestamp: Date.now() });
    if (viewOnceStubs.size > 500) {
      const oldest = viewOnceStubs.keys().next().value;
      if (oldest) viewOnceStubs.delete(oldest);
    }
    console.warn(
      `[ViewOnce] ⚠️ WhatsApp withheld media for View-Once ${id} in ${chatJid} (sent <unavailable type="view_once"/> stub). Re-link as Android Companion in Dashboard to receive full View-Once payloads.`
    );
  }

  public static wasReceivedAsStub(id: string): boolean {
    return viewOnceStubs.has(id);
  }

  public static getStubCount(): number {
    return viewOnceStubs.size;
  }

  /**
   * Helper to download media buffer directly using stream or reuploadRequest fallback
   */
  private static async downloadBuffer(
    rawMedia: any,
    mediaType: "image" | "video" | "audio",
    fallbackMsg: any,
    sock: WASocket
  ): Promise<Buffer | null> {
    const normalizedMedia = this.normalizeMediaObject(rawMedia);

    if (!this.hasDecryptableMedia(normalizedMedia)) {
      console.warn(
        `[ViewOnce] Skipping download: missing mediaKey or directPath/url (hasKey=${Boolean(
          this.toBinaryBuffer(rawMedia?.mediaKey)
        )}, hasUrl=${Boolean(rawMedia?.url)}, hasDirectPath=${Boolean(rawMedia?.directPath)})`
      );
      return null;
    }

    // 1. Primary path: Direct AES-CBC stream decryption via downloadContentFromMessage
    try {
      const stream = await downloadContentFromMessage(normalizedMedia, mediaType);
      const chunks: Buffer[] = [];
      for await (const chunk of stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const fullBuffer = Buffer.concat(chunks);
      if (fullBuffer.length > 0) {
        return fullBuffer;
      }
    } catch (e: any) {
      console.warn(`[ViewOnce] Direct stream download attempt notice:`, e?.message || e);
    }

    // 2. Fallback: downloadMediaMessage with updateMediaMessage re-upload request
    try {
      const mediaKeyName =
        mediaType === "image"
          ? "imageMessage"
          : mediaType === "video"
            ? "videoMessage"
            : "audioMessage";
      const normalizedFallback = {
        ...fallbackMsg,
        message: { [mediaKeyName]: normalizedMedia },
      };
      const ctx = sock.updateMediaMessage
        ? {
            logger: silentLogger as any,
            reuploadRequest: (m: any) => sock.updateMediaMessage(m),
          }
        : undefined;
      const buf = await downloadMediaMessage(normalizedFallback, "buffer", {}, ctx);
      if (buf && (buf as Buffer).length > 0) {
        return buf as Buffer;
      }
    } catch (e: any) {
      console.warn(`[ViewOnce] downloadMediaMessage fallback notice:`, e?.message || e);
    }

    return null;
  }

  /**
   * Recursively search any WhatsApp protobuf message tree for View-Once media
   * (handles viewOnceMessage, viewOnceMessageV2, viewOnceMessageV2Extension,
   * ephemeralMessage, deviceSentMessage, associatedChildMessage, ptvMessage, etc.)
   */
  private static findMediaRecursive(
    node: any,
    insideViewOnce: boolean,
    requireViewOnce: boolean,
    depth = 0
  ): ExtractedViewOnceMedia | null {
    if (!node || typeof node !== "object" || depth > 14) return null;

    if (node.imageMessage && typeof node.imageMessage === "object") {
      const vo = insideViewOnce || Boolean(node.imageMessage.viewOnce);
      if (!requireViewOnce || vo) {
        const normalized = this.normalizeMediaObject(node.imageMessage);
        return {
          mediaType: "image",
          innerPayload: { imageMessage: normalized },
          caption: normalized.caption || "",
          rawMedia: normalized,
        };
      }
    }

    const vid = node.videoMessage || node.ptvMessage;
    if (vid && typeof vid === "object") {
      const vo = insideViewOnce || Boolean(vid.viewOnce);
      if (!requireViewOnce || vo) {
        const normalized = this.normalizeMediaObject(vid);
        return {
          mediaType: "video",
          innerPayload: { videoMessage: normalized },
          caption: normalized.caption || "",
          rawMedia: normalized,
        };
      }
    }

    if (node.audioMessage && typeof node.audioMessage === "object") {
      const vo = insideViewOnce || Boolean(node.audioMessage.viewOnce);
      if (!requireViewOnce || vo) {
        const normalized = this.normalizeMediaObject(node.audioMessage);
        return {
          mediaType: "audio",
          innerPayload: { audioMessage: normalized },
          caption: "View-Once Voice Note",
          rawMedia: normalized,
        };
      }
    }

    for (const [key, val] of Object.entries(node)) {
      if (!val || typeof val !== "object" || Buffer.isBuffer(val) || Array.isArray(val)) {
        continue;
      }
      if (key === "contextInfo" || key === "quotedMessage" || key === "messageContextInfo") {
        continue;
      }
      const nextInsideVo = insideViewOnce || /viewonce/i.test(key);
      const found = this.findMediaRecursive(val, nextInsideVo, requireViewOnce, depth + 1);
      if (found) return found;
    }

    return null;
  }

  /**
   * Deeply unwrap WhatsApp messages to find view-once content across all layers
   */
  public static extractViewOnce(msg: WAMessage): ExtractedViewOnceMedia | null {
    if (!msg.message) return null;
    const isFlaggedOnKey = Boolean((msg.key as any)?.isViewOnce);
    return this.findMediaRecursive(msg.message, isFlaggedOnKey, true, 0);
  }

  /**
   * Extract media from a quoted message for `.save` even if WhatsApp stripped `viewOnce: true`
   */
  public static extractQuotedMedia(quotedMessage: any): ExtractedViewOnceMedia | null {
    if (!quotedMessage) return null;
    return this.findMediaRecursive(quotedMessage, false, false, 0);
  }

  /**
   * Inspect, decrypt, save to Dashboard View-Once Vault, and deliver to personal self-chat
   */
  public static handleIncomingMessage(sock: WASocket, msg: WAMessage) {
    if (!msg.key?.id) return;

    const senderJid = msg.key.participant || msg.key.remoteJid || "";
    const fromChatJid = msg.key.remoteJid || "";

    // If WhatsApp delivered a stripped `<unavailable type="view_once"/>` stub with no message payload
    if (!msg.message) {
      if ((msg.key as any)?.isViewOnce) {
        this.trackViewOnceStub(msg.key.id, fromChatJid, senderJid);
      }
      return;
    }

    // Deduplicate so the same View-Once is never double-processed or double-delivered
    if (inFlightViewOnce.has(msg.key.id) || MediaCache.getViewOnce(msg.key.id)?.mediaBuffer) {
      return;
    }

    const extracted = this.extractViewOnce(msg);
    if (!extracted) return;

    // If WhatsApp sent a viewOnce shell with empty mediaKey, record as stub and don't pollute cache
    if (!this.hasDecryptableMedia(extracted.rawMedia)) {
      this.trackViewOnceStub(msg.key.id, fromChatJid, senderJid);
      return;
    }

    // Clear any prior stub marker now that the real payload arrived (e.g. via PDO resend!)
    viewOnceStubs.delete(msg.key.id);
    inFlightViewOnce.add(msg.key.id);

    const { mediaType, innerPayload, caption, rawMedia } = extracted;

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
    const selfJid = getOwnerSelfJid(sock);

    // Pre-decrypt media immediately upon arrival before WhatsApp media tokens expire
    this.downloadBuffer(rawMedia, mediaType, normalizedMsg, sock)
      .then(async (buf) => {
        if (!buf) {
          console.warn(`[ViewOnce] Could not pre-download buffer for ${msg.key.id}`);
          return;
        }
        const hydratedEntry: CachedViewOnce = { ...cachedEntry, mediaBuffer: buf };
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
              timestamp: hydratedEntry.timestamp,
            });
            console.log(`[ViewOnce] 💾 Saved View-Once ${msg.key.id} to Dashboard Vault!`);
          }
        } catch (dbErr: any) {
          console.warn(`[ViewOnce] Dashboard save warning:`, dbErr?.message);
        }

        // 2. Auto-save: Deliver straight to user's personal "Message yourself" chat!
        if (config.waAutoSaveViewOnce && selfJid) {
          await this.deliverViewOnceToPrivate(sock, hydratedEntry, selfJid);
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
      const defaultSelfJid = getOwnerSelfJid(sock);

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
          cached.messagePayload?.message?.ptvMessage ||
          cached.messagePayload?.message?.audioMessage;
        const downloaded = await this.downloadBuffer(
          rawMedia,
          cached.mediaType,
          cached.messagePayload,
          sock
        );
        if (downloaded) {
          buffer = downloaded;
          MediaCache.saveBuffer(cached.id, buffer);
        }
      }

      if (!buffer || buffer.length === 0) {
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
