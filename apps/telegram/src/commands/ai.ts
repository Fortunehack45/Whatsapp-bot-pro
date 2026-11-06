import { Composer } from "grammy";
import { UniversalAiService, config } from "@bot/core";

export const aiComposer = new Composer();

aiComposer.command(["ai", "ask"], async (ctx) => {
  const prompt = ctx.match.trim();
  if (!prompt) {
    const providerName =
      config.aiProvider === "grok"
        ? "Grok (xAI)"
        : config.aiProvider === "openrouter"
        ? `OpenRouter (${config.aiModel})`
        : "Gemini AI";

    return ctx.reply(
      `🧠 *${providerName} Assistant*\n\nUsage: \`/ai <your question>\`\nExample: \`/ai Explain how quantum computing works\``,
      { parse_mode: "Markdown" }
    );
  }

  const thinkingMsg = await ctx.reply("🤔 Thinking...");

  try {
    const response = await UniversalAiService.chat(prompt);
    await ctx.api.editMessageText(ctx.chat.id, thinkingMsg.message_id, response, {
      parse_mode: "Markdown",
    });
  } catch (error: any) {
    // If Markdown parsing fails due to raw characters, fallback to plain text
    await ctx.api.editMessageText(
      ctx.chat.id,
      thinkingMsg.message_id,
      await UniversalAiService.chat(prompt)
    );
  }
});
