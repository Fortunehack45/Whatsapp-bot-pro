import http from "node:http";
import handler from "./api/index.js";
import { config, getDataDir, getDeploymentPlatform } from "@bot/core";
import { WhatsAppClient } from "@bot/whatsapp/client";
import { createTelegramBot } from "@bot/telegram/bot";

// Global resilience handlers to keep server alive across WebSocket network drops
process.on("unhandledRejection", (reason: any) => {
  console.warn("[Server Notice] Unhandled rejection prevented from crashing process:", reason?.message || reason);
});

process.on("uncaughtException", (err) => {
  console.warn("[Server Notice] Uncaught exception prevented from crashing process:", err?.message || err);
});

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const PLATFORM = getDeploymentPlatform();

function getPublicBaseUrl(): string {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/+$/, "");
  if (process.env.RENDER_EXTERNAL_URL) return process.env.RENDER_EXTERNAL_URL.replace(/\/+$/, "");
  if (process.env.RAILWAY_PUBLIC_DOMAIN) return `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`;
  if (process.env.FLY_APP_NAME) return `https://${process.env.FLY_APP_NAME}.fly.dev`;
  if (process.env.KOYEB_PUBLIC_DOMAIN) return `https://${process.env.KOYEB_PUBLIC_DOMAIN}`;
  return `http://localhost:${PORT}`;
}

const server = http.createServer((req, res) => {
  Promise.resolve(handler(req, res)).catch((err) => {
    console.error("[HTTP Handler Error]:", err?.message || err);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
    }
    if (!res.writableEnded) {
      res.end(JSON.stringify({ error: "Internal server error" }));
    }
  });
});

let telegramBot: ReturnType<typeof createTelegramBot> = null;
let isShuttingDown = false;

async function gracefulShutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n[Server] Received ${signal}. Shutting down cleanly...`);

  try {
    if (telegramBot) {
      await telegramBot.stop().catch(() => {});
    }
  } catch (_) {}

  try {
    await WhatsAppClient.getInstance().shutdown();
  } catch (_) {}

  server.close(() => {
    console.log("[Server] HTTP server closed cleanly.");
    process.exit(0);
  });

  // Force exit safety timer for cloud orchestrators (Render/Railway/Fly/Docker)
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on("SIGTERM", () => {
  gracefulShutdown("SIGTERM");
});
process.on("SIGINT", () => {
  gracefulShutdown("SIGINT");
});

server.listen(PORT, HOST, () => {
  const baseUrl = getPublicBaseUrl();
  console.log("\n========================================================");
  console.log(`🚀 ${config.botName} Server is ONLINE! [Platform: ${PLATFORM}]`);
  console.log(`🌐 Web Dashboard: ${baseUrl}`);
  console.log(`📱 Connect WhatsApp in Browser: ${baseUrl}`);
  console.log(`⚡ API Health Status: ${baseUrl}/api/health`);
  console.log(`💾 Persistent Data Dir: ${getDataDir()}`);
  console.log("========================================================\n");

  // 1. Initialize WhatsApp Multi-Device client (unless explicitly disabled)
  if (process.env.DISABLE_WHATSAPP !== "true") {
    console.log("📱 Initializing WhatsApp Service...");
    const wa = WhatsAppClient.getInstance();
    wa.start().catch((err) => {
      console.error("[WhatsApp] Startup Notice:", err.message);
    });
  } else {
    console.log("ℹ️ [WhatsApp] Disabled via DISABLE_WHATSAPP=true.");
  }

  // 2. Initialize Telegram Bot if token configured (and not disabled or webhook-only)
  if (process.env.DISABLE_TELEGRAM === "true") {
    console.log("ℹ️ [Telegram] Disabled via DISABLE_TELEGRAM=true.");
  } else if (process.env.TELEGRAM_USE_WEBHOOK === "true") {
    console.log("✈️ [Telegram] Webhook mode active at POST /api/telegram.");
  } else if (config.telegramToken) {
    try {
      console.log("✈️ Initializing Telegram Service...");
      telegramBot = createTelegramBot();
      if (telegramBot) {
        telegramBot.start({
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
