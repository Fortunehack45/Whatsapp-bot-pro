import { Composer } from "grammy";
import { NewsService } from "@bot/core";

export const newsComposer = new Composer();

newsComposer.command("news", async (ctx) => {
  const category = ctx.match.trim() || "general";
  const statusMsg = await ctx.reply(`📰 Fetching latest ${category} news...`);

  try {
    const articles = await NewsService.getLatestNews(category, 5);
    if (articles.length === 0) {
      return ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        "❌ Could not fetch news at the moment."
      );
    }

    let newsText = `🗞️ *Latest ${category.toUpperCase()} Headlines*\n\n`;
    for (let i = 0; i < articles.length; i++) {
      const a = articles[i];
      newsText += `${i + 1}. *${a.title}*\n📰 Source: ${a.source}\n🔗 [Read More](${a.link})\n\n`;
    }

    await ctx.api.editMessageText(ctx.chat.id, statusMsg.message_id, newsText, {
      parse_mode: "Markdown",
      link_preview_options: { is_disabled: true },
    });
  } catch (error: any) {
    console.error("[Telegram News Error]:", error.message);
    await ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `❌ Error fetching news: ${error.message}`
    );
  }
});
