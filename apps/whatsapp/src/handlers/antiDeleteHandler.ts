import {
  downloadMediaMessage,
  proto,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import pino from "pino";
import { config, DmMessageStore, FirebaseBotService } from "@bot/core";
import { cacheMessageForRetry } from "../client.js";

const silentLogger = pino({ level: "silent" });

export class AntiDeleteHandler {
  /**
   * Handle message revoke (delete for everyone) events
   */
  public static async handleRevoke(sock: WASocket, msg: WAMessage) {
    if (!config.waAntiDeleteDm) return;

    const protocolMsg = msg.message?.protocolMessage;
    if (
      !protocolMsg ||
      protocolMsg.type !== proto.Message.ProtocolMessage.Type.REVOKE
    ) {
      return;
    }

    const targetKey = protocolMsg.key;
    if (!targetKey || !targetKey.id) return;

    const chatJid = targetKey.remoteJid || msg.key.remoteJid || "";

    // STRICT CHECK: Only process 1-on-1 DM chats, explicitly ignore group chats!
    if (chatJid.endsWith("@g.us")) {
      return;
    }

    const deletedId = targetKey.id;
    console.log(
      `[AntiDelete] Detected message deletion in DM chat ${chatJid} for message ID: ${deletedId}`
    );

    const cached = DmMessageStore.get(deletedId);
    if (!cached) {
      console.log(
        `[AntiDelete] Message ${deletedId} was not found in DM store (may have preceded bot startup).`
      );
      return;
    }

    // Determine recipient private chat (Owner phone JID preferred to prevent "Waiting for this message")
    const ownerPhone = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
    const ownerLid = sock.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
    const ownerPhoneJid = ownerPhone ? `${ownerPhone}@s.whatsapp.net` : "";
    const recipientJid = ownerPhoneJid || ownerLid || chatJid;

    const senderNumber = cached.senderJid.split("@")[0].split(":")[0];
    const sentTime = new Date(cached.timestamp).toLocaleTimeString();
    const sentDate = new Date(cached.timestamp).toLocaleDateString();

    const bannerHeader =
      `🚨 *[${config.botName}] Deleted DM Message Recovered*\n` +
      `━━━━━━━━━━━━━━━━━━━━\n` +
      `👤 *From:* @${senderNumber}\n` +
      `🕒 *Sent At:* ${sentTime} (${sentDate})\n` +
      `💬 *Chat:* DM\n` +
      `━━━━━━━━━━━━━━━━━━━━\n`;

    try {
      let mediaBase64: string | undefined;

      if (cached.mediaType) {
        // Recover and decrypt media
        const ctx = sock.updateMediaMessage
          ? {
              logger: silentLogger as any,
              reuploadRequest: (m: any) => sock.updateMediaMessage(m),
            }
          : undefined;
        const buffer = (await downloadMediaMessage(
          cached.rawMessage,
          "buffer",
          {},
          ctx
        )) as Buffer;

        mediaBase64 = buffer.toString("base64");

        const caption =
          bannerHeader +
          (cached.caption ? `📝 *Caption:* ${cached.caption}\n` : "") +
          `\n_Sent privately to you because the contact deleted this message._`;

        let sentMsg: any;
        if (cached.mediaType === "image") {
          sentMsg = await sock.sendMessage(recipientJid, {
            image: buffer,
            caption,
            mentions: [cached.senderJid],
          });
        } else if (cached.mediaType === "video") {
          sentMsg = await sock.sendMessage(recipientJid, {
            video: buffer,
            caption,
            mentions: [cached.senderJid],
          });
        } else if (cached.mediaType === "audio") {
          sentMsg = await sock.sendMessage(recipientJid, {
            audio: buffer,
            mimetype: "audio/mp4",
            ptt: true, // Voice note
          });
        } else if (cached.mediaType === "sticker") {
          sentMsg = await sock.sendMessage(recipientJid, {
            sticker: buffer,
          });
        } else {
          sentMsg = await sock.sendMessage(recipientJid, {
            document: buffer,
            mimetype: "application/octet-stream",
            fileName: "recovered_file",
            caption,
            mentions: [cached.senderJid],
          });
        }

        if (sentMsg?.key?.id && sentMsg?.message) {
          cacheMessageForRetry(sentMsg.key.id, sentMsg.message);
        }
      } else {
        // Recover text message
        const messageText =
          bannerHeader +
          `\n💬 *Recovered Message:*\n"${cached.text || "[Empty Message]"}"\n\n` +
          `_Sent privately to you because the contact deleted this message._`;

        const sentMsg = await sock.sendMessage(recipientJid, {
          text: messageText,
          mentions: [cached.senderJid],
        });

        if (sentMsg?.key?.id && sentMsg?.message) {
          cacheMessageForRetry(sentMsg.key.id, sentMsg.message);
        }
      }

      // Record in Firebase under this WhatsApp number
      if (ownerPhone) {
        await FirebaseBotService.recordDeletedMessage(ownerPhone, {
          id: deletedId,
          senderJid: cached.senderJid,
          senderNumber,
          chatJid,
          timestamp: cached.timestamp,
          text: cached.text,
          mediaType: cached.mediaType,
          mediaBase64,
          caption: cached.caption,
        });
      }

      console.log(
        `[AntiDelete] Successfully recovered and delivered deleted message ${deletedId} to ${recipientJid}`
      );
    } catch (error: any) {
      console.error(
        `[AntiDelete] Failed to dispatch recovered DM message:`,
        error.message
      );
    }
  }
}
