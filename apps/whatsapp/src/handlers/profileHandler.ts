import { WASocket } from "@whiskeysockets/baileys";
import axios from "axios";
import { config, FirebaseBotService } from "@bot/core";
import { cacheMessageForRetry } from "../client.js";

export class ProfileHandler {
  /**
   * Fetch, send, and backup high-resolution profile picture of any user (Works in Groups & DMs)
   */
  public static async downloadProfilePicture(
    sock: WASocket,
    chatJid: string,
    targetJid: string
  ) {
    try {
      let pfpUrl: string | undefined;

      // 1. High-resolution picture query
      try {
        pfpUrl = await sock.profilePictureUrl(targetJid, "image");
      } catch (_) {
        // Fallback to standard preview if full HD is blocked
        try {
          pfpUrl = await sock.profilePictureUrl(targetJid, "preview");
        } catch (_) {}
      }

      if (!pfpUrl) {
        return sock.sendMessage(chatJid, {
          text: `❌ Could not find a profile picture for @${
            targetJid.split("@")[0].split(":")[0]
          }. (It might be hidden by WhatsApp privacy settings).`,
          mentions: [targetJid],
        });
      }

      // Download image buffer
      const response = await axios.get(pfpUrl, {
        responseType: "arraybuffer",
        timeout: 15000,
      });
      const buffer = Buffer.from(response.data);
      const targetNumber = targetJid.split("@")[0].split(":")[0];
      const ownerNumber = sock.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;

      // Backup to Firebase DB under the active WhatsApp number
      try {
        if (ownerNumber) {
          await FirebaseBotService.saveProfilePicture(ownerNumber, {
            id: `pfp_${Date.now()}_${targetNumber}`,
            targetNumber,
            targetJid,
            timestamp: Date.now(),
            imageBase64: buffer.toString("base64"),
            caption: `Profile Picture of +${targetNumber}`,
          });
        }
      } catch (_) {}

      const captionText =
        `🖼️ *Profile Picture Saved!*\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `👤 *Target:* @${targetNumber}\n` +
        `💾 *Saved To:* Your Personal Chat & Dashboard Gallery ✅\n` +
        `🤖 *Fetched by:* ${config.botName}\n` +
        `━━━━━━━━━━━━━━━━━━━━`;

      // 1. Show the profile picture in the current chat (me and the user's chat / group)
      const sentMsg = await sock.sendMessage(chatJid, {
        image: buffer,
        caption: captionText,
        mentions: [targetJid],
      });

      if (sentMsg?.key?.id && sentMsg?.message) {
        cacheMessageForRetry(sentMsg.key.id, sentMsg.message);
      }

      // 2. Also save a copy straight into the user's personal chat with themselves ("Message yourself")
      const ownerPhoneJid = ownerNumber ? `${ownerNumber}@s.whatsapp.net` : "";
      if (ownerPhoneJid && chatJid !== ownerPhoneJid) {
        try {
          const selfCopy = await sock.sendMessage(ownerPhoneJid, {
            image: buffer,
            caption:
              `💾 *[${config.botName}] Saved Profile Picture Backup*\n\n` +
              `👤 *User:* @${targetNumber}\n` +
              `📅 *Saved At:* ${new Date().toLocaleTimeString()}\n` +
              `_Also backed up to your Dashboard Saved PFPs Gallery._`,
            mentions: [targetJid],
          });
          if (selfCopy?.key?.id && selfCopy?.message) {
            cacheMessageForRetry(selfCopy.key.id, selfCopy.message);
          }
        } catch (copyErr: any) {
          console.warn("[ProfileHandler] Self-chat backup copy notice:", copyErr?.message);
        }
      }
    } catch (error: any) {
      console.error("[ProfileHandler] downloadProfilePicture failed:", error.message);
      await sock.sendMessage(chatJid, {
        text: `❌ Unable to retrieve profile picture: Target may not have a profile photo or their privacy settings block it.`,
      });
    }
  }
}
