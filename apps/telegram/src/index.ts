import { createTelegramBot } from "./bot.js";
import { config } from "@bot/core";

console.log(`🚀 Starting ${config.botName} Telegram Service...`);
const bot = createTelegramBot();

if (bot) {
  bot.start({
    onStart: (botInfo) => {
      console.log(
        `✅ [Telegram] Bot @${botInfo.username} is online and listening for commands!`
      );
    },
  });
}
