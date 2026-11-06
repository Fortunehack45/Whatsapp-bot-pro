import {
  downloadMediaMessage,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import { config } from "@bot/core";

export class StatusHandler {
  /**
   * Handle incoming status broadcast messages
   */
  public static async handleStatusBroadcast(sock: WASocket, msg: WAMessage) {
    if (msg.key.remoteJid !== "status@broadcast") return;

    // Auto-view status
    if (config.waAutoViewStatus) {
      try {
        await sock.readMessages([msg.key]);
        const sender = msg.key.participant || "Unknown Contact";
        console.log(`[Status] Auto-viewed status story from ${sender}`);
      } catch (err: any) {
        console.error("[Status] Failed to mark status as viewed:", err.message);
      }
    }
  }

  /**
   * Download and save a status message
   */
  public static async saveStatusMedia(
    sock: WASocket,
    msg: WAMessage,
    targetChatJid: string
  ) {
    try {
      const isStatus =
        msg.key.remoteJid === "status@broadcast" ||
        (msg.message as any)?.extendedTextMessage?.contextInfo?.remoteJid ===
          "status@broadcast";

      const buffer = (await downloadMediaMessage(
        msg,
        "buffer",
        {}
      )) as Buffer;

      const isVideo = !!msg.message?.videoMessage;
      const isImage = !!msg.message?.imageMessage;

      const caption =
        `📥 *[${config.botName}] Status Saved*\n` +
        `👤 Contact: @${(msg.key.participant || "").split("@")[0]}`;

      if (isVideo) {
        await sock.sendMessage(targetChatJid, {
          video: buffer,
          caption,
          mentions: [msg.key.participant || ""],
        });
      } else if (isImage) {
        await sock.sendMessage(targetChatJid, {
          image: buffer,
          caption,
          mentions: [msg.key.participant || ""],
        });
      }
    } catch (error: any) {
      console.error("[Status] Failed to save status media:", error.message);
      await sock.sendMessage(targetChatJid, {
        text: `❌ Could not download status: ${error.message}`,
      });
    }
  }
}
