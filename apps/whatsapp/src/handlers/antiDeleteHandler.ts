import {
  downloadMediaMessage,
  proto,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import { config, DmMessageStore } from "@bot/core";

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

    // Determine recipient private chat (Owner JID or Bot self-DM)
    let recipientJid = "";
    if (config.waOwnerNumber) {
      recipientJid = `${config.waOwnerNumber}@s.whatsapp.net`;
    } else if (sock.user?.id) {
      recipientJid = sock.user.id.split(":")[0] + "@s.whatsapp.net";
    } else {
      recipientJid = chatJid;
    }

    const senderNumber = cached.senderJid.split("@")[0];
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
      if (cached.mediaType) {
        // Recover and decrypt media
        const buffer = (await downloadMediaMessage(
          cached.rawMessage,
          "buffer",
          {}
        )) as Buffer;

        const caption =
          bannerHeader +
          (cached.caption ? `📝 *Caption:* ${cached.caption}\n` : "") +
          `\n_Sent privately to you because the contact deleted this message._`;

        if (cached.mediaType === "image") {
          await sock.sendMessage(recipientJid, {
            image: buffer,
            caption,
            mentions: [cached.senderJid],
          });
        } else if (cached.mediaType === "video") {
          await sock.sendMessage(recipientJid, {
            video: buffer,
            caption,
            mentions: [cached.senderJid],
          });
        } else if (cached.mediaType === "audio") {
          await sock.sendMessage(recipientJid, {
            audio: buffer,
            mimetype: "audio/mp4",
            ptt: true, // Voice note
          });
          await sock.sendMessage(recipientJid, {
            text:
              bannerHeader +
              `🎤 *Deleted Voice Note Recovered above*\n` +
              `_Sent privately to you._`,
            mentions: [cached.senderJid],
          });
        } else if (cached.mediaType === "sticker") {
          await sock.sendMessage(recipientJid, {
            sticker: buffer,
          });
          await sock.sendMessage(recipientJid, {
            text:
              bannerHeader +
              `🖼️ *Deleted Sticker Recovered above*\n` +
              `_Sent privately to you._`,
            mentions: [cached.senderJid],
          });
        } else {
          await sock.sendMessage(recipientJid, {
            document: buffer,
            mimetype: "application/octet-stream",
            fileName: "recovered_file",
            caption,
            mentions: [cached.senderJid],
          });
        }
      } else {
        // Recover text message
        const messageText =
          bannerHeader +
          `\n💬 *Recovered Message:*\n"${cached.text || "[Empty Message]"}"\n\n` +
          `_Sent privately to you because the contact deleted this message._`;

        await sock.sendMessage(recipientJid, {
          text: messageText,
          mentions: [cached.senderJid],
        });
      }

      console.log(
        `[AntiDelete] Successfully dispatched recovered DM message ${deletedId} to ${recipientJid}`
      );
    } catch (error: any) {
      console.error(
        `[AntiDelete] Failed to dispatch recovered DM message:`,
        error.message
      );
    }
  }
}
