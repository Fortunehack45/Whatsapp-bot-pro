import { Composer, InputFile } from "grammy";
import fs from "node:fs";
import { AppDownloader, config } from "@bot/core";

export const appComposer = new Composer();

appComposer.command(["apk", "app"], async (ctx) => {
  const query = ctx.match.trim();
  if (!query) {
    return ctx.reply(
      `📱 *Android APK Downloader*\n\nUsage: \`/apk <app name>\`\nExample: \`/apk Telegram\``,
      { parse_mode: "Markdown" }
    );
  }

  const statusMsg = await ctx.reply(`🔍 Searching APK for *"${query}"*...`, {
    parse_mode: "Markdown",
  });

  try {
    const apps = await AppDownloader.searchApps(query, 1);
    if (apps.length === 0) {
      return ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        `❌ No apps found for "${query}".`
      );
    }

    const app = apps[0];
    const caption =
      `📱 *${app.name}*\n` +
      `📦 *Package:* \`${app.packageName}\`\n` +
      `🏷️ *Version:* ${app.version}\n` +
      `💾 *Size:* ${app.sizeFormatted}\n\n` +
      `🔗 [Direct Download Link](${app.downloadUrl})`;

    // If app size is under 50MB, upload APK directly to chat
    if (app.sizeBytes < 50 * 1024 * 1024) {
      await ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        `⏳ Downloading *${app.name}* APK to upload to Telegram...`,
        { parse_mode: "Markdown" }
      );

      const { filePath } = await AppDownloader.downloadApk(
        app.downloadUrl,
        app.name,
        config.maxDownloadSizeMb
      );

      await ctx.replyWithDocument(new InputFile(filePath), {
        caption,
        parse_mode: "Markdown",
      });

      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);
      try {
        fs.unlinkSync(filePath);
      } catch (_) {}
    } else {
      // Send card with direct link
      await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);
      if (app.icon) {
        await ctx.replyWithPhoto(new InputFile(new URL(app.icon)), {
          caption,
          parse_mode: "Markdown",
        });
      } else {
        await ctx.reply(caption, { parse_mode: "Markdown" });
      }
    }
  } catch (error: any) {
    console.error("[Telegram App Error]:", error.message);
    await ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `❌ Failed to download APK: ${error.message}`
    );
  }
});
