import { WASocket } from "@whiskeysockets/baileys";
import axios from "axios";
import { config } from "@bot/core";

export class ProfileHandler {
  /**
   * Fetch and send high-resolution profile picture of any user (even in groups)
   */
  public static async downloadProfilePicture(
    sock: WASocket,
    chatJid: string,
    targetJid: string
  ) {
    try {
      // High-resolution picture query
      const pfpUrl = await sock.profilePictureUrl(targetJid, "image");

      if (!pfpUrl) {
        return sock.sendMessage(chatJid, {
          text: `❌ Could not find a profile picture for @${
            targetJid.split("@")[0]
          }. (It might be hidden by privacy settings).`,
          mentions: [targetJid],
        });
      }

      // Download image buffer
      const response = await axios.get(pfpUrl, { responseType: "arraybuffer" });
      const buffer = Buffer.from(response.data);

      const targetNumber = targetJid.split("@")[0];
      await sock.sendMessage(chatJid, {
        image: buffer,
        caption: `🖼️ *Profile Picture of @${targetNumber}*\nFetched by ${config.botName}`,
        mentions: [targetJid],
      });
    } catch (error: any) {
      console.error("[ProfileHandler] downloadProfilePicture failed:", error.message);
      await sock.sendMessage(chatJid, {
        text: `❌ Unable to retrieve profile picture: Target may not have a profile photo or their privacy settings block it.`,
      });
    }
  }
}
