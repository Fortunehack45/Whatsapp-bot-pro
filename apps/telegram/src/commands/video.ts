import { Composer, InputFile } from "grammy";
import fs from "node:fs";
import { SocialDownloader, config } from "@bot/core";

export const videoComposer = new Composer();

videoComposer.command(
  ["video", "dl", "yt", "tiktok", "ig", "fb", "x", "twitter"],
  async (ctx) => {
    const url = ctx.match.trim();
    if (!url) {
      return ctx.reply(
        `🎬 *Social Video Downloader*\n\n` +
          `Supports: YouTube, TikTok (No Watermark), Instagram Reels, Facebook, X (Twitter)\n\n` +
          `Usage: \`/dl <link>\`\nExample: \`/dl https://...\``,
        { parse_mode: "Markdown" }
      );
    }

    const statusMsg = await ctx.reply("⏳ Downloading video, please wait...", {
      parse_mode: "Markdown",
    });

    try {
      const vid = await SocialDownloader.downloadVideo(
        url,
        config.maxDownloadSizeMb
      );

      await ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        "📤 Uploading video to Telegram..."
      );

      await ctx.replyWithVideo(new InputFile(vid.filePath), {
        caption:
          `🎬 *${vid.title}*\n` +
          `👤 *Channel:* ${vid.uploader || "Social Media"}\n` +
          `💾 *Size:* ${(vid.fileSize / (1024 * 1024)).toFixed(1)} MB\n` +
          `🤖 *Delivered by:* ${config.botName}`,
        parse_mode: "Markdown",
      });

      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);

      try {
        fs.unlinkSync(vid.filePath);
      } catch (_) {}
    } catch (error: any) {
      console.error("[Telegram Video Error]:", error.message);
      await ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        `❌ Failed to download video: ${error.message}`
      );
    }
  }
);
