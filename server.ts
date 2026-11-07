import http from "node:http";
import handler from "./api/index.js";
import { config } from "@bot/core";
import { WhatsAppClient } from "./apps/whatsapp/dist/client.js";
import { createTelegramBot } from "./apps/telegram/dist/bot.js";

// Global resilience handlers to keep server alive across WebSocket network drops
process.on("unhandledRejection", (reason: any) => {
  console.warn("[Server Notice] Unhandled rejection prevented from crashing process:", reason?.message || reason);
});

process.on("uncaughtException", (err) => {
  console.warn("[Server Notice] Uncaught exception prevented from crashing process:", err?.message || err);
});

const PORT = parseInt(process.env.PORT || "3000", 10);

const server = http.createServer((req, res) => {
  handler(req, res);
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("\n========================================================");
  console.log(`🚀 ${config.botName} Localhost Server is ONLINE!`);
  console.log(`🌐 Web Dashboard: http://localhost:${PORT}`);
  console.log(`📱 Connect WhatsApp in Browser: http://localhost:${PORT}`);
  console.log(`⚡ API Health Status: http://localhost:${PORT}/api/health`);
  console.log("========================================================\n");

  // 1. Initialize WhatsApp Multi-Device client
  console.log("📱 Initializing WhatsApp Service...");
  const wa = WhatsAppClient.getInstance();
  wa.start().catch((err) => {
    console.error("[WhatsApp] Startup Notice:", err.message);
  });

  // 2. Initialize Telegram Bot if token configured
  if (config.telegramToken) {
    try {
      console.log("✈️ Initializing Telegram Service...");
      const bot = createTelegramBot();
      if (bot) {
        bot.start({
          onStart: (info) => {
            console.log(`✅ [Telegram] @${info.username} is listening for commands!`);
          },
        });
      }
    } catch (tgErr: any) {
      console.error("[Telegram] Startup Notice:", tgErr.message);
    }
  } else {
    console.log("ℹ️ [Telegram] No TELEGRAM_BOT_TOKEN set in .env (Telegram bot is on standby).");
  }
});
