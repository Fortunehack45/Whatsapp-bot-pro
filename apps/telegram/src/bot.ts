import { Bot } from "grammy";
import { config } from "@bot/core";
import { helpComposer } from "./commands/help.js";
import { musicComposer } from "./commands/music.js";
import { videoComposer } from "./commands/video.js";
import { movieComposer } from "./commands/movie.js";
import { appComposer } from "./commands/app.js";
import { newsComposer } from "./commands/news.js";
import { aiComposer } from "./commands/ai.js";
import { pingComposer } from "./commands/ping.js";

export function createTelegramBot(): Bot | null {
  if (!config.telegramToken) {
    console.log(
      "\n⚠️ [Telegram] TELEGRAM_BOT_TOKEN is not set in .env!\n" +
        "Please get a token from @BotFather on Telegram and set TELEGRAM_BOT_TOKEN in .env\n"
    );
    return null;
  }

  const bot = new Bot(config.telegramToken);

  // Register commands
  bot.use(helpComposer);
  bot.use(musicComposer);
  bot.use(videoComposer);
  bot.use(movieComposer);
  bot.use(appComposer);
  bot.use(newsComposer);
  bot.use(aiComposer);
  bot.use(pingComposer);

  // Global error handler
  bot.catch((err) => {
    console.error(`[Telegram Bot Error] ${err.name}:`, err.error);
  });

  return bot;
}
