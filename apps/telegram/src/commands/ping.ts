import { Composer } from "grammy";
import { SystemInfo, config } from "@bot/core";

export const pingComposer = new Composer();

pingComposer.command(["ping", "speed"], async (ctx) => {
  const start = Date.now();
  const sentMsg = await ctx.reply("🏓 Pinging...");
  const latency = Date.now() - start;

  const stats = SystemInfo.getStats();

  const pingText =
    `🏓 *Pong!*\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `⚡ *Latency:* \`${latency} ms\`\n` +
    `⏳ *Uptime:* ${stats.uptimeFormatted}\n` +
    `💾 *Memory:* ${stats.memoryUsageMb.formatted}\n` +
    `🧠 *AI Engine:* ${config.aiProvider.toUpperCase()} (${config.aiModel})\n` +
    `🤖 *Bot:* ${config.botName} v1.0.0\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `_Type /help to see all available commands!_`;

  await ctx.api.editMessageText(ctx.chat.id, sentMsg.message_id, pingText, {
    parse_mode: "Markdown",
  });
});
