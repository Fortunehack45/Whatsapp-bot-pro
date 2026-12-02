import type { IncomingMessage, ServerResponse } from "node:http";
import crypto from "node:crypto";
import {
  config,
  SystemInfo,
  FirebaseBotService,
  getDeploymentPlatform,
  isServerlessRuntime,
} from "@bot/core";
import { createTelegramBot } from "@bot/telegram/bot";
import { webhookCallback } from "grammy";
import { WhatsAppClient } from "@bot/whatsapp/client";

const ADMIN_TOKEN_SECRET =
  process.env.ADMIN_PANEL_SECRET ||
  crypto.createHash("sha256").update(`omnibot-admin-${process.env.BOT_NAME || "OmniBot"}`).digest("hex");

function createAdminToken(email: string): string {
  const payload = Buffer.from(JSON.stringify({ email, role: "admin", iat: Date.now() })).toString("base64url");
  const sig = crypto.createHmac("sha256", ADMIN_TOKEN_SECRET).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyAdminToken(authHeader?: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return false;
  const token = authHeader.slice(7).trim();
  const [payload, sig] = token.split(".");
  if (!payload || !sig) return false;
  const expected = crypto.createHmac("sha256", ADMIN_TOKEN_SECRET).update(payload).digest("base64url");
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Parse JSON request body safely on BOTH Vercel Serverless (where req.body may already be parsed)
 * and standalone Node.js HTTP servers (Render, Railway, Fly.io, Docker, VPS).
 */
function parseJsonBody(req: IncomingMessage): Promise<any> {
  const preParsed = (req as any).body;
  if (preParsed !== undefined && preParsed !== null) {
    if (typeof preParsed === "object" && !Buffer.isBuffer(preParsed)) {
      return Promise.resolve(preParsed);
    }
    try {
      const str = Buffer.isBuffer(preParsed) ? preParsed.toString("utf8") : String(preParsed);
      return Promise.resolve(str ? JSON.parse(str) : {});
    } catch (_) {
      return Promise.resolve({});
    }
  }

  if (req.readableEnded) {
    return Promise.resolve({});
  }

  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (_) {
        resolve({});
      }
    });
    req.on("error", () => resolve({}));
  });
}

let tgWebhookHandler: ((req: IncomingMessage, res: ServerResponse) => unknown) | null = null;

if (config.telegramToken) {
  try {
    const bot = createTelegramBot();
    if (bot) {
      // Universal Node + Vercel webhook adapter (works whether req.body is pre-parsed or streamed)
      tgWebhookHandler = webhookCallback(bot, (req: IncomingMessage, res: ServerResponse) => {
        const secretHeader = req.headers["x-telegram-bot-api-secret-token"];
        return {
          get update() {
            return parseJsonBody(req);
          },
          header: Array.isArray(secretHeader) ? secretHeader[0] : secretHeader,
          end: () => {
            if (!res.writableEnded) res.end();
          },
          respond: (json: string) => {
            if (!res.headersSent) {
              res.writeHead(200, { "Content-Type": "application/json" });
            }
            if (!res.writableEnded) res.end(json);
          },
          unauthorized: () => {
            if (!res.headersSent) {
              res.writeHead(401, { "Content-Type": "text/plain" });
            }
            if (!res.writableEnded) res.end("secret token is wrong");
          },
        };
      });
    }
  } catch (err) {
    console.error("[Webhook] Telegram bot init error:", err);
  }
}

/**
 * Optional hybrid-mode proxy: when BOT_BACKEND_URL is configured (e.g. Dashboard on Vercel
 * connected to a 24/7 WhatsApp worker on Render/Railway/Fly/VPS), proxy live WhatsApp
 * endpoints cleanly to the persistent worker.
 */
async function proxyToWorker(
  req: IncomingMessage,
  res: ServerResponse,
  pathAndQuery: string
): Promise<boolean> {
  const backendUrl = config.botBackendUrl;
  if (!backendUrl || req.headers["x-omni-proxied"] === "1") {
    return false;
  }

  try {
    const method = req.method || "GET";
    const headers: Record<string, string> = {
      "x-omni-proxied": "1",
      Accept: "application/json",
    };
    if (req.headers.authorization) {
      headers.Authorization = req.headers.authorization;
    }

    let bodyStr: string | undefined;
    if (method !== "GET" && method !== "HEAD") {
      const parsedBody = await parseJsonBody(req);
      bodyStr = JSON.stringify(parsedBody);
      headers["Content-Type"] = "application/json";
    }

    const upstream = await fetch(`${backendUrl}${pathAndQuery}`, {
      method,
      headers,
      body: bodyStr,
      signal: AbortSignal.timeout(45_000),
    });

    const text = await upstream.text();
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
    });
    res.end(text);
    return true;
  } catch (err: any) {
    res.writeHead(502, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: `Failed to reach persistent bot worker at BOT_BACKEND_URL: ${err?.message || err}`,
      })
    );
    return true;
  }
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const parsedUrl = new URL(req.url || "/", "http://localhost");
  const url = parsedUrl.pathname;
  const searchParams = parsedUrl.searchParams;
  const pathAndQuery = `${url}${parsedUrl.search}`;
  const wa = WhatsAppClient.getInstance();
  const isServerless = isServerlessRuntime();
  const deploymentPlatform = getDeploymentPlatform();
  const backendProxyActive = Boolean(config.botBackendUrl);

  // Hydrate Firebase cloud state on cold starts before serving API routes
  if (url.startsWith("/api/")) {
    await FirebaseBotService.ensureReady();
  } else {
    FirebaseBotService.init();
  }

  // 1. Health check endpoint
  if (url === "/api/health" || url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "healthy",
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        botName: config.botName,
        deploymentPlatform,
        isServerless,
        backendProxyActive,
        whatsappPersistentSupport: !isServerless || backendProxyActive,
        whatsappStatus: wa.connectionStatus,
        whatsappLastDisconnectCode: wa.lastDisconnectCode,
        whatsappLastDisconnectReason: wa.lastDisconnectReason,
        telegramConfigured: Boolean(config.telegramToken),
        aiProvider: config.aiProvider,
        antiDeleteDm: config.waAntiDeleteDm,
        autoSaveViewOnce: config.waAutoSaveViewOnce,
        autoViewStatus: config.waAutoViewStatus,
        firebaseMode: FirebaseBotService.isCloudSynced() ? "firebase-cloud" : "local-json",
      })
    );
  }

  // 2. WhatsApp & System Status API
  if (url === "/api/status" && req.method === "GET") {
    if (backendProxyActive && (await proxyToWorker(req, res, pathAndQuery))) {
      return;
    }
    const stats = SystemInfo.getStats();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: wa.connectionStatus,
        user: wa.activeUser,
        pairedProfile: wa.pairedProfile,
        viewOnceStubCount: wa.viewOnceStubCount,
        qrDataUrl: wa.latestQrDataUrl,
        latestPairingCode: wa.latestPairingCode,
        defaultPhoneNumber: config.waPhoneNumber || "",
        lastDisconnectCode: wa.lastDisconnectCode,
        lastDisconnectReason: wa.lastDisconnectReason,
        sessionBase64: wa.latestSessionBase64,
        deploymentPlatform,
        isServerless,
        backendProxyActive,
        whatsappPersistentSupport: !isServerless || backendProxyActive,
        telegramConfigured: Boolean(config.telegramToken),
        firebaseMode: FirebaseBotService.isCloudSynced() ? "firebase-cloud" : "local-json",
        stats,
        config: {
          botName: config.botName,
          botPrefix: config.botPrefix,
          aiProvider: config.aiProvider,
          aiModel: config.aiModel,
          antiDeleteDm: config.waAntiDeleteDm,
          autoSaveViewOnce: config.waAutoSaveViewOnce,
          autoViewStatus: config.waAutoViewStatus,
        },
      })
    );
  }

  // 3. Automations live toggle API
  if (url === "/api/config/automations" && req.method === "PUT") {
    if (backendProxyActive && (await proxyToWorker(req, res, pathAndQuery))) {
      return;
    }
    try {
      const body = await parseJsonBody(req);
      if (typeof body.antiDeleteDm === "boolean") {
        config.waAntiDeleteDm = body.antiDeleteDm;
      }
      if (typeof body.autoSaveViewOnce === "boolean") {
        config.waAutoSaveViewOnce = body.autoSaveViewOnce;
      }
      if (typeof body.autoViewStatus === "boolean") {
        config.waAutoViewStatus = body.autoViewStatus;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          success: true,
          config: {
            antiDeleteDm: config.waAntiDeleteDm,
            autoSaveViewOnce: config.waAutoSaveViewOnce,
            autoViewStatus: config.waAutoViewStatus,
          },
        })
      );
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 4. WhatsApp Pairing Code API
  if (url === "/api/pair" && req.method === "POST") {
    if (backendProxyActive && (await proxyToWorker(req, res, pathAndQuery))) {
      return;
    }
    try {
      const body = await parseJsonBody(req);
      const phone = (body.phoneNumber || config.waPhoneNumber || "").replace(/\D/g, "");

      if (!phone || phone.length < 8) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(
          JSON.stringify({
            error:
              "Please provide a valid phone number with your country code (e.g. 2348012345678).",
          })
        );
      }

      const code = await wa.requestPairingCode(phone);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          success: true,
          pairingCode: code,
          phoneNumber: phone,
          serverlessNotice: isServerless
            ? "Paired on Vercel Serverless. For 24/7 uninterrupted WhatsApp WebSocket listening, deploy the worker on Render/Railway/Fly/VPS (and optionally link it via BOT_BACKEND_URL)."
            : undefined,
          instructions:
            "Open WhatsApp > Settings > Linked Devices > Link with phone number instead > Enter this code.",
        })
      );
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error:
            err.message ||
            "Failed to request pairing code. Please try clicking again in a few seconds.",
        })
      );
    }
  }

  // 4b. Re-Link WhatsApp Session as Android Companion (enables full View-Once media decryption)
  if (url === "/api/whatsapp/relink" && req.method === "POST") {
    if (backendProxyActive && (await proxyToWorker(req, res, pathAndQuery))) {
      return;
    }
    try {
      await wa.resetAndRelinkSession();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          success: true,
          pairedProfile: wa.pairedProfile,
          message:
            "Session reset cleanly for Android Companion pairing. Enter your phone number to generate an 8-digit pairing code or scan the fresh QR code.",
        })
      );
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message || "Failed to reset WhatsApp session." }));
    }
  }

  // 5. Telegram Webhook handler
  if (url.startsWith("/api/telegram") && req.method === "POST") {
    if (tgWebhookHandler) {
      return tgWebhookHandler(req, res);
    } else {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(
        JSON.stringify({
          error: "TELEGRAM_BOT_TOKEN is not configured in environment.",
        })
      );
    }
  }

  // ==========================================
  // FIREBASE MULTI-USER & DATABASE API ROUTES
  // ==========================================

  // 6. Auth: Register User (Gmail + Password with scrypt hashing)
  if (url === "/api/auth/register" && req.method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const user = await FirebaseBotService.registerUser({
        email: body.email || "",
        password: body.password || "",
        displayName: body.displayName || "",
      });
      await FirebaseBotService.flushToCloud();
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: true, user }));
    } catch (err: any) {
      res.writeHead(400, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 7. Auth: Login User (Gmail + Password verification)
  if (url === "/api/auth/login" && req.method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const user = await FirebaseBotService.authenticateUser({
        email: body.email || "",
        password: body.password || "",
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: true, user }));
    } catch (err: any) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 8. Numbers: Get Numbers for User
  if (url === "/api/numbers" && req.method === "GET") {
    const userId = searchParams.get("userId") || "admin_default";
    const numbers = FirebaseBotService.getUserNumbers(userId);

    if (numbers.length === 0 && wa.activeUser?.id) {
      const activeNumber = wa.activeUser.id.split(":")[0];
      await FirebaseBotService.linkWhatsAppNumber(userId, activeNumber, {
        label: `Primary (+${activeNumber})`,
        pushName: wa.activeUser.name || "Primary Line",
        status: wa.connectionStatus,
        sessionBase64: wa.latestSessionBase64 || undefined,
      });
      await FirebaseBotService.flushToCloud();
    }

    const updatedNumbers = FirebaseBotService.getUserNumbers(userId);
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: true, numbers: updatedNumbers }));
  }

  // 9. Numbers: Link New Number
  if (url === "/api/numbers" && req.method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const userId = body.userId || "admin_default";
      const phone = (body.phoneNumber || "").replace(/\D/g, "");
      const label = body.label || `WhatsApp +${phone}`;

      if (!phone || phone.length < 8) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Please enter a valid phone number." }));
      }

      const linked = await FirebaseBotService.linkWhatsAppNumber(userId, phone, {
        label,
        status: "connecting",
      });
      await FirebaseBotService.flushToCloud();

      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: true, number: linked }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 10. Numbers: Update Contact Command Rules or Global Disabled Commands
  if (url === "/api/numbers/settings" && req.method === "PUT") {
    try {
      const body = await parseJsonBody(req);
      const phone = (body.phoneNumber || "").replace(/\D/g, "");
      const contactJid = (body.contactJid || "").trim();
      const disabledCommands = Array.isArray(body.disabledCommands) ? body.disabledCommands : [];

      if (!phone) {
        res.writeHead(400, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Phone number required." }));
      }

      if (contactJid) {
        FirebaseBotService.updateContactCommandSettings(phone, contactJid, disabledCommands);
      } else {
        FirebaseBotService.updateGlobalDisabledCommands(phone, disabledCommands);
      }
      await FirebaseBotService.flushToCloud();

      const updated = FirebaseBotService.getNumber(phone);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: true, number: updated }));
    } catch (err: any) {
      res.writeHead(500, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message }));
    }
  }

  // 11. Deleted Messages Vault API
  if (url === "/api/deleted-messages" && req.method === "GET") {
    const phone =
      searchParams.get("phoneNumber") ||
      (wa.activeUser?.id ? wa.activeUser.id.split(":")[0] : config.waPhoneNumber);
    const messages = phone ? FirebaseBotService.getDeletedMessages(phone) : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: true, phoneNumber: phone, messages }));
  }

  // 11b. Dedicated Saved View-Once Vault API
  if (url === "/api/view-once" && req.method === "GET") {
    const phone =
      searchParams.get("phoneNumber") ||
      (wa.activeUser?.id ? wa.activeUser.id.split(":")[0] : config.waPhoneNumber);
    const items = phone ? FirebaseBotService.getSavedViewOnce(phone) : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: true, phoneNumber: phone, items }));
  }

  // 12. Saved Profile Pictures Gallery API
  if (url === "/api/pfps" && req.method === "GET") {
    const phone =
      searchParams.get("phoneNumber") ||
      (wa.activeUser?.id ? wa.activeUser.id.split(":")[0] : config.waPhoneNumber);
    const pfps = phone ? FirebaseBotService.getSavedProfilePictures(phone) : [];
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: true, phoneNumber: phone, pfps }));
  }

  // 13. Real-Time Analytics API (100% real recorded data, zero fake/sample values)
  if (url === "/api/analytics" && req.method === "GET") {
    const rangeParam = searchParams.get("range");
    const range = rangeParam === "24h" || rangeParam === "7d" ? rangeParam : "30d";
    const phoneNumber = searchParams.get("phoneNumber") || "";
    const chatParam = searchParams.get("chatType");
    const chatType =
      chatParam === "group" || chatParam === "dm" || chatParam === "self" ? chatParam : "all";
    const featureParam = searchParams.get("feature");
    const feature =
      featureParam === "media" || featureParam === "privacy" || featureParam === "ai" || featureParam === "other"
        ? featureParam
        : "all";

    const analytics = FirebaseBotService.getAnalyticsSummary({
      range,
      phoneNumber,
      chatType,
      feature,
    });
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(JSON.stringify({ success: true, analytics }));
  }

  // 14. Admin Panel Auth Login (Standalone /admin only — never linked from main dashboard)
  if (url === "/api/admin/login" && req.method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const email = (body.email || "").trim().toLowerCase();
      const password = body.password || "";
      const user = await FirebaseBotService.authenticateUser({ email, password });
      if (user.role !== "admin") {
        res.writeHead(403, { "Content-Type": "application/json" });
        return res.end(JSON.stringify({ error: "Administrator privileges required." }));
      }
      const token = createAdminToken(user.email);
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ success: true, token, user }));
    } catch (err: any) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: err.message || "Invalid admin credentials." }));
    }
  }

  // 15. Admin Stats API (Requires valid Admin Bearer token)
  if (url === "/api/admin/stats" && req.method === "GET") {
    if (!verifyAdminToken(req.headers.authorization)) {
      res.writeHead(401, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: "Admin authentication required." }));
    }
    const adminStats = FirebaseBotService.getAdminStats();
    const users = FirebaseBotService.getAllUsers();
    const numbers = FirebaseBotService.getAllConnectedNumbers();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        success: true,
        stats: adminStats,
        users,
        numbers,
      })
    );
  }

  // 16. Standalone Admin Panel UI (ONLY accessible directly at /admin — zero links from /)
  if (url === "/admin" || url === "/admin/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${config.botName} — Standalone Admin Console</title>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://unpkg.com/lucide@latest"></script>
  <style>
    body { background: #FAFAFC; color: #111827; font-family: 'Inter', -apple-system, sans-serif; }
    .card { background: #FFFFFF; border: 1px solid #EAECEF; border-radius: 14px; }
    .pill { background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 9px; font-size: 13px; color: #374151; }
  </style>
</head>
<body class="min-h-screen bg-[#FAFAFC] text-gray-900 antialiased">
  <!-- Admin Login Gate -->
  <div id="admin-login-view" class="min-h-screen flex items-center justify-center p-4">
    <div class="card w-full max-w-sm p-6 space-y-4 shadow-sm">
      <div class="flex items-center gap-3">
        <div class="w-9 h-9 rounded-xl bg-[#631BFF] text-white flex items-center justify-center"><i data-lucide="shield" class="w-5 h-5"></i></div>
        <div>
          <h1 class="text-[15px] font-bold text-gray-900">${config.botName} Admin Console</h1>
          <p class="text-[12px] text-gray-500">Restricted platform database metrics</p>
        </div>
      </div>
      <div id="adm-err" class="hidden text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2"></div>
      <div class="space-y-3">
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Admin Email</label>
          <input id="adm-email" type="email" value="admin@omnibot.io" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-[#631BFF]" />
        </div>
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Password</label>
          <input id="adm-pass" type="password" placeholder="Enter admin password" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-[#631BFF]" />
        </div>
      </div>
      <button onclick="adminLogin()" class="w-full py-2.5 rounded-[10px] bg-[#631BFF] hover:bg-[#5111DB] text-white text-[13px] font-semibold transition">Sign In to Admin Panel</button>
    </div>
  </div>

  <!-- Admin Dashboard Content -->
  <div id="admin-main-view" class="hidden min-h-screen flex flex-col">
    <header class="h-14 bg-white border-b border-[#EAECEF] px-4 flex items-center justify-between sticky top-0 z-20">
      <div class="flex items-center gap-2.5">
        <div class="w-8 h-8 rounded-lg bg-[#631BFF] text-white flex items-center justify-center"><i data-lucide="shield" class="w-4 h-4"></i></div>
        <span class="text-[15px] font-semibold text-gray-900">${config.botName} — Platform Admin Panel</span>
      </div>
      <div class="flex items-center gap-2">
        <button onclick="fetchAdminStats()" class="pill px-3 py-1.5 font-medium flex items-center gap-1.5"><i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh</button>
        <button onclick="adminLogout()" class="pill px-3 py-1.5 font-medium text-rose-600">Sign Out</button>
      </div>
    </header>
    <main class="w-full px-3 lg:px-4 py-4 space-y-4">
      <div class="grid grid-cols-2 lg:grid-cols-5 gap-3">
        <div class="card p-4"><div class="text-[12px] text-gray-500">Registered Users</div><div id="a-users" class="text-[26px] font-semibold tabular-nums mt-1">0</div></div>
        <div class="card p-4"><div class="text-[12px] text-gray-500">Connected Numbers</div><div id="a-numbers" class="text-[26px] font-semibold tabular-nums mt-1">0</div></div>
        <div class="card p-4"><div class="text-[12px] text-gray-500">Saved View-Once</div><div id="a-viewonce" class="text-[26px] font-semibold tabular-nums mt-1">0</div></div>
        <div class="card p-4"><div class="text-[12px] text-gray-500">Deleted Msgs Vaulted</div><div id="a-deleted" class="text-[26px] font-semibold tabular-nums mt-1">0</div></div>
        <div class="card p-4"><div class="text-[12px] text-gray-500">Saved PFPs</div><div id="a-pfps" class="text-[26px] font-semibold tabular-nums mt-1">0</div></div>
      </div>
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="card p-5">
          <h2 class="text-[14.5px] font-semibold mb-3">Registered User Directory</h2>
          <div class="overflow-x-auto"><table class="w-full text-left text-[13px]"><thead><tr class="border-b border-[#EAECEF] text-gray-500 text-[12px]"><th class="pb-2">User / Email</th><th class="pb-2">Role</th><th class="pb-2">Joined</th></tr></thead><tbody id="a-users-body" class="divide-y divide-[#EAECEF]"></tbody></table></div>
        </div>
        <div class="card p-5">
          <h2 class="text-[14.5px] font-semibold mb-3">All Connected WhatsApp Numbers</h2>
          <div class="overflow-x-auto"><table class="w-full text-left text-[13px]"><thead><tr class="border-b border-[#EAECEF] text-gray-500 text-[12px]"><th class="pb-2">Phone Number</th><th class="pb-2">Label</th><th class="pb-2">Status</th></tr></thead><tbody id="a-numbers-body" class="divide-y divide-[#EAECEF]"></tbody></table></div>
        </div>
      </div>
    </main>
  </div>

  <script>
    let adminToken = sessionStorage.getItem('omni_admin_token') || '';
    async function adminLogin() {
      const email = document.getElementById('adm-email').value.trim();
      const password = document.getElementById('adm-pass').value;
      const err = document.getElementById('adm-err');
      err.classList.add('hidden');
      const res = await fetch('/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password })
      });
      const data = await res.json();
      if (res.ok && data.token) {
        adminToken = data.token;
        sessionStorage.setItem('omni_admin_token', adminToken);
        showAdminMain();
      } else {
        err.textContent = data.error || 'Login failed';
        err.classList.remove('hidden');
      }
    }
    function adminLogout() {
      adminToken = '';
      sessionStorage.removeItem('omni_admin_token');
      document.getElementById('admin-main-view').classList.add('hidden');
      document.getElementById('admin-login-view').classList.remove('hidden');
    }
    async function showAdminMain() {
      document.getElementById('admin-login-view').classList.add('hidden');
      document.getElementById('admin-main-view').classList.remove('hidden');
      await fetchAdminStats();
    }
    async function fetchAdminStats() {
      const res = await fetch('/api/admin/stats', { headers: { Authorization: 'Bearer ' + adminToken } });
      if (res.status === 401) return adminLogout();
      const data = await res.json();
      if (data.stats) {
        document.getElementById('a-users').textContent = data.stats.totalUsers;
        document.getElementById('a-numbers').textContent = data.stats.totalNumbers;
        document.getElementById('a-viewonce').textContent = data.stats.totalSavedViewOnce || 0;
        document.getElementById('a-deleted').textContent = data.stats.totalDeletedMessages;
        document.getElementById('a-pfps').textContent = data.stats.totalSavedPfps;
      }
      document.getElementById('a-users-body').innerHTML = (data.users || []).map(u => \`
        <tr>
          <td class="py-2.5"><div class="font-semibold">\${u.displayName}</div><div class="text-[11.5px] font-mono text-gray-500">\${u.email}</div></td>
          <td class="py-2.5"><span class="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-[#F4F0FF] text-[#5111DB] uppercase">\${u.role}</span></td>
          <td class="py-2.5 font-mono text-[12px] text-gray-500">\${new Date(u.createdAt).toLocaleDateString()}</td>
        </tr>
      \`).join('');
      document.getElementById('a-numbers-body').innerHTML = (data.numbers || []).map(n => \`
        <tr>
          <td class="py-2.5 font-mono font-semibold">+\${n.phoneNumber}</td>
          <td class="py-2.5 text-gray-600">\${n.label || 'WhatsApp Line'}</td>
          <td class="py-2.5"><span class="text-[11px] font-semibold px-2 py-0.5 rounded-full \${n.status === 'connected' ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-700'}">\${n.status}</span></td>
        </tr>
      \`).join('');
    }
    window.addEventListener('DOMContentLoaded', () => {
      lucide.createIcons();
      if (adminToken) showAdminMain();
    });
  </script>
</body>
</html>`);
  }

  // =========================================================================
  // 14. COHESIVE LIGHT-VIOLET MULTI-PAGE WHATSAPP BOT DASHBOARD
  //     Modelled on Screenrove Product Analytics visual system, 100% WhatsApp Bot
  // =========================================================================
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${config.botName} — WhatsApp Bot Dashboard & Analytics</title>
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap" rel="stylesheet" />
  <script src="https://cdn.tailwindcss.com"></script>
  <script src="https://unpkg.com/lucide@latest"></script>
  <script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
  <script>
    tailwind.config = {
      theme: {
        extend: {
          fontFamily: {
            sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'sans-serif'],
            mono: ['"JetBrains Mono"', 'monospace'],
          },
          colors: {
            violetBrand: {
              50: '#F4F0FF',
              100: '#E9E0FF',
              200: '#D4C2FF',
              400: '#9B72FF',
              500: '#7B3FFF',
              600: '#631BFF',
              700: '#5111DB',
            },
            canvas: '#FAFAFC',
            sidebar: '#F5F5F9',
            hairline: '#EAECEF',
          }
        }
      }
    }
  </script>
  <style>
    body { background: #FAFAFC; color: #111827; font-family: 'Inter', -apple-system, sans-serif; }
    .card { background: #FFFFFF; border: 1px solid #EAECEF; border-radius: 14px; }
    .pill { background: #FFFFFF; border: 1px solid #E5E7EB; border-radius: 9px; font-size: 13px; color: #374151; transition: border-color .15s, background .15s; }
    .pill:hover { border-color: #D1D5DB; background: #F9FAFB; }
    .nav-item { position: relative; display: flex; align-items: center; gap: 10px; width: 100%; padding: 8px 14px; border-radius: 9px; font-size: 13.5px; font-weight: 500; color: #52525B; transition: all .15s ease; text-align: left; }
    .nav-item:hover { background: #ECECF4; color: #111827; }
    .nav-item.active { background: #ECEAF6; color: #111827; font-weight: 600; }
    .nav-item.active::after { content: ''; position: absolute; right: -12px; top: 6px; bottom: 6px; width: 3px; border-radius: 3px 0 0 3px; background: #631BFF; }
    .tab-underline { padding: 10px 4px; font-size: 13.5px; font-weight: 500; color: #6B7280; border-bottom: 2px solid transparent; transition: all .15s; }
    .tab-underline.active { color: #111827; font-weight: 600; border-bottom-color: #631BFF; }
    .switch-track { width: 42px; height: 24px; border-radius: 9999px; background: #D1D5DB; position: relative; transition: background .2s; cursor: pointer; }
    .switch-track.on { background: #631BFF; }
    .switch-thumb { width: 18px; height: 18px; border-radius: 9999px; background: #FFFFFF; position: absolute; top: 3px; left: 3px; transition: transform .2s; box-shadow: 0 1px 2px rgba(0,0,0,0.18); }
    .switch-track.on .switch-thumb { transform: translateX(18px); }
    ::-webkit-scrollbar { width: 6px; height: 6px; }
    ::-webkit-scrollbar-track { background: transparent; }
    ::-webkit-scrollbar-thumb { background: #D8DBE4; border-radius: 999px; }
  </style>
</head>
<body class="min-h-screen flex bg-canvas text-gray-900 antialiased selection:bg-violetBrand-100 selection:text-violetBrand-700">

  <!-- MOBILE SIDEBAR BACKDROP -->
  <div id="mobile-backdrop" onclick="toggleMobileSidebar(false)" class="fixed inset-0 bg-black/25 z-30 hidden lg:hidden"></div>

  <!-- ================= PERSISTENT LEFT SIDEBAR ================= -->
  <aside id="sidebar" class="fixed lg:static inset-y-0 left-0 z-40 w-[248px] bg-sidebar border-r border-hairline flex flex-col shrink-0 transform -translate-x-full lg:translate-x-0 transition-transform duration-200">
    <!-- Brand -->
    <div class="px-4 pt-4 pb-3 flex items-center gap-3">
      <div class="w-9 h-9 rounded-xl bg-violetBrand-600 flex items-center justify-center text-white shadow-sm shrink-0">
        <i data-lucide="bot" class="w-5 h-5"></i>
      </div>
      <div class="min-w-0">
        <div class="text-[14px] font-bold text-gray-900 leading-tight truncate">${config.botName}</div>
        <div id="sidebar-workspace-sub" class="text-[11.5px] text-gray-500 truncate">WhatsApp Bot Suite</div>
      </div>
    </div>

    <!-- Primary Quick Action Pill (Matches Reference Button Style) -->
    <div class="px-3 pb-4">
      <button onclick="openPairModal()" class="w-full py-2 px-3 bg-white hover:bg-gray-50 border border-gray-200 rounded-[10px] text-[13px] font-semibold text-gray-800 flex items-center justify-center gap-2 shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition">
        <span class="w-4 h-4 rounded bg-violetBrand-600 text-white inline-flex items-center justify-center text-[11px] font-bold">+</span>
        <span>Link Number</span>
      </button>
    </div>

    <!-- Navigation Sections -->
    <nav class="flex-1 px-3 space-y-5 overflow-y-auto pb-4">
      <!-- Platform Group -->
      <div>
        <div class="px-3 mb-1.5 text-[11px] font-medium text-gray-400 tracking-wide">Platform</div>
        <div class="space-y-0.5">
          <button onclick="navigate('overview')" id="nav-overview" class="nav-item">
            <i data-lucide="gauge" class="w-4 h-4 text-gray-500"></i>
            <span>Dashboard</span>
          </button>
          <button onclick="navigate('numbers')" id="nav-numbers" class="nav-item">
            <i data-lucide="smartphone" class="w-4 h-4 text-gray-500"></i>
            <span>Connected Numbers</span>
            <span id="badge-numbers" class="ml-auto text-[11px] font-medium text-gray-500 bg-white border border-gray-200 px-1.5 py-0.2 rounded-md">1</span>
          </button>
          <button onclick="navigate('analytics')" id="nav-analytics" class="nav-item active">
            <i data-lucide="bar-chart-2" class="w-4 h-4 text-gray-700"></i>
            <span>Analytics</span>
          </button>
          <button onclick="navigate('automations')" id="nav-automations" class="nav-item">
            <i data-lucide="zap" class="w-4 h-4 text-gray-500"></i>
            <span>Automations</span>
            <span class="ml-auto text-[10.5px] font-semibold text-violetBrand-600 bg-violetBrand-50 px-1.5 py-0.5 rounded-full">Live</span>
          </button>
          <button onclick="navigate('rules')" id="nav-rules" class="nav-item">
            <i data-lucide="sliders-horizontal" class="w-4 h-4 text-gray-500"></i>
            <span>Contact Rules</span>
          </button>
        </div>
      </div>

      <!-- Vault & Media Group -->
      <div>
        <div class="px-3 mb-1.5 text-[11px] font-medium text-gray-400 tracking-wide">Vault &amp; Media</div>
        <div class="space-y-0.5">
          <button onclick="navigate('viewonce')" id="nav-viewonce" class="nav-item">
            <i data-lucide="eye" class="w-4 h-4 text-gray-500"></i>
            <span>Saved View-Once</span>
            <span id="badge-viewonce" class="ml-auto text-[11px] font-semibold text-violetBrand-600 bg-violetBrand-50 px-1.5 py-0.2 rounded-md">0</span>
          </button>
          <button onclick="navigate('vault')" id="nav-vault" class="nav-item">
            <i data-lucide="archive" class="w-4 h-4 text-gray-500"></i>
            <span>Deleted Messages</span>
            <span id="badge-vault" class="ml-auto text-[11px] font-semibold text-violetBrand-600 bg-violetBrand-50 px-1.5 py-0.2 rounded-md">0</span>
          </button>
          <button onclick="navigate('pfps')" id="nav-pfps" class="nav-item">
            <i data-lucide="image" class="w-4 h-4 text-gray-500"></i>
            <span>Saved PFPs</span>
            <span id="badge-pfps" class="ml-auto text-[11px] font-medium text-gray-500 bg-white border border-gray-200 px-1.5 py-0.2 rounded-md">0</span>
          </button>
          <button onclick="navigate('commands')" id="nav-commands" class="nav-item">
            <i data-lucide="terminal" class="w-4 h-4 text-gray-500"></i>
            <span>Commands</span>
          </button>
        </div>
      </div>
    </nav>

    <!-- Floating Setup Progress Card (Matches Reference Onboarding Card) -->
    <div id="setup-widget" class="mx-3 mb-3 p-3.5 bg-white border border-hairline rounded-xl shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
      <div class="flex items-center justify-between mb-2">
        <button onclick="navigate('overview')" class="flex items-center gap-1.5 text-[12.5px] font-semibold text-gray-800 hover:text-violetBrand-600">
          <i data-lucide="list-checks" class="w-3.5 h-3.5 text-gray-500"></i>
          <span>Bot Setup</span>
        </button>
        <button onclick="document.getElementById('setup-widget').classList.add('hidden')" class="text-gray-400 hover:text-gray-600">
          <i data-lucide="x" class="w-3.5 h-3.5"></i>
        </button>
      </div>
      <div class="w-full h-1.5 bg-gray-100 rounded-full overflow-hidden mb-1.5">
        <div id="setup-progress-bar" class="h-full bg-violetBrand-600 rounded-full transition-all duration-300" style="width: 80%"></div>
      </div>
      <div id="setup-progress-label" class="text-[11px] text-gray-500">80% completed</div>
    </div>

    <!-- Bottom Workspace Settings Link -->
    <div class="px-3 pb-3 pt-1 border-t border-hairline space-y-0.5">
      <button onclick="navigate('settings')" id="nav-settings" class="nav-item">
        <i data-lucide="settings" class="w-4 h-4 text-gray-500"></i>
        <span>Account &amp; Settings</span>
      </button>
    </div>
  </aside>

  <!-- ================= MAIN VIEWPORT ================= -->
  <div class="flex-1 flex flex-col min-w-0 min-h-screen relative">

    <!-- SHARED TOP HEADER BAR (Tight edge-to-edge margins, consistent across all 11 pages) -->
    <header class="h-14 bg-canvas/90 backdrop-blur border-b border-hairline px-3 lg:px-4 flex items-center justify-between sticky top-0 z-20">
      <div class="flex items-center gap-3 min-w-0">
        <button onclick="toggleMobileSidebar(true)" class="lg:hidden p-1.5 rounded-lg hover:bg-gray-100 text-gray-600">
          <i data-lucide="panel-left" class="w-4 h-4"></i>
        </button>
        <i data-lucide="panel-left" class="hidden lg:block w-4 h-4 text-gray-400"></i>
        <h1 id="page-title" class="text-[16px] font-semibold text-gray-900 tracking-tight truncate">Analytics</h1>
        <span id="live-status-pill" class="hidden sm:inline-flex items-center gap-1.5 text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
          <span id="live-status-text">Checking...</span>
        </span>
      </div>

      <div class="flex items-center gap-2.5">
        <!-- Active Line Selector -->
        <div class="hidden sm:flex items-center gap-1.5 bg-white border border-gray-200 rounded-lg px-2.5 py-1">
          <i data-lucide="phone" class="w-3.5 h-3.5 text-violetBrand-600"></i>
          <select id="header-number-select" onchange="onNumberChanged(this.value)" class="text-[12.5px] font-medium text-gray-700 bg-transparent focus:outline-none cursor-pointer font-mono">
            <option value="">Loading line...</option>
          </select>
        </div>

        <!-- User Account Pill -->
        <button onclick="openAuthModal()" class="flex items-center gap-2 hover:bg-gray-100 px-2 py-1 rounded-lg transition">
          <span id="header-user-initials" class="w-7 h-7 rounded-full bg-gray-200 text-gray-700 text-[11.5px] font-semibold flex items-center justify-center uppercase">AD</span>
          <span id="header-user-name" class="hidden md:inline text-[13px] font-medium text-gray-700 max-w-[130px] truncate">Administrator</span>
          <i data-lucide="chevrons-up-down" class="w-3.5 h-3.5 text-gray-400 hidden md:inline"></i>
        </button>

        <!-- Help / Commands Button -->
        <button onclick="navigate('commands')" title="Bot Commands Reference" class="w-7 h-7 rounded-full border border-gray-200 bg-white hover:bg-gray-50 flex items-center justify-center text-gray-500">
          <i data-lucide="help-circle" class="w-4 h-4"></i>
        </button>
      </div>
    </header>

    <!-- ================= PAGE 1: ANALYTICS (Flagship Screenrove Layout) ================= -->
    <main id="page-analytics" class="page-view px-3 lg:px-4 py-4 space-y-4 w-full pb-20">
      <!-- Filter Bar (Matches Reference Pill Controls) -->
      <div class="flex flex-wrap items-center justify-between gap-2.5">
        <div class="flex flex-wrap items-center gap-2">
          <select id="filter-range" onchange="loadRealAnalytics()" class="pill px-3 py-1.5 font-medium cursor-pointer focus:outline-none focus:border-violetBrand-500">
            <option value="30d">Last 30 days</option>
            <option value="7d">Last 7 days</option>
            <option value="24h">Last 24 hours</option>
          </select>
          <select id="filter-number" onchange="onAnalyticsNumberFilterChanged(this.value)" class="pill px-3 py-1.5 font-medium cursor-pointer focus:outline-none focus:border-violetBrand-500">
            <option value="">All numbers</option>
          </select>
          <select id="filter-chat-type" onchange="loadRealAnalytics()" class="pill px-3 py-1.5 font-medium cursor-pointer focus:outline-none focus:border-violetBrand-500">
            <option value="all">All chats</option>
            <option value="group">Group chats</option>
            <option value="dm">1-on-1 DMs</option>
            <option value="self">Self chat</option>
          </select>
          <select id="filter-feature" onchange="loadRealAnalytics()" class="pill px-3 py-1.5 font-medium cursor-pointer focus:outline-none focus:border-violetBrand-500">
            <option value="all">All tools</option>
            <option value="media">Music &amp; Video</option>
            <option value="privacy">View-Once &amp; Anti-Delete</option>
            <option value="ai">AI &amp; News</option>
          </select>
        </div>

        <div class="relative w-full sm:w-64">
          <i data-lucide="search" class="w-3.5 h-3.5 text-gray-400 absolute left-3 top-1/2 -translate-y-1/2"></i>
          <input id="analytics-search" oninput="renderAnalyticsCommandRows()" type="text" placeholder="Search commands..." class="w-full pill pl-8 pr-3 py-1.5 focus:outline-none focus:border-violetBrand-500" />
        </div>
      </div>

      <!-- ROW 1: Bot Overview + Command Usage Funnel (2-Column Equal Cards) -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <!-- Module 1: Bot Activity Overview -->
        <div class="card p-5">
          <div class="flex items-center gap-2 mb-5">
            <i data-lucide="activity" class="w-4 h-4 text-gray-500"></i>
            <h2 class="text-[14.5px] font-semibold text-gray-900">Bot activity overview</h2>
          </div>
          <div class="grid grid-cols-2 gap-y-6 gap-x-6">
            <div>
              <div class="text-[12.5px] text-gray-500 mb-1">Commands executed</div>
              <div id="kpi-commands" class="text-[26px] font-semibold text-gray-900 tracking-tight tabular-nums">0</div>
            </div>
            <div>
              <div class="text-[12.5px] text-gray-500 mb-1">Linked WhatsApp lines</div>
              <div id="kpi-lines" class="text-[26px] font-semibold text-gray-900 tracking-tight tabular-nums">1</div>
            </div>
            <div>
              <div class="text-[12.5px] text-gray-500 mb-1 flex items-center gap-1">
                <span>View-Once saved</span>
              </div>
              <button onclick="navigate('viewonce')" id="kpi-viewonce" class="text-[26px] font-semibold text-gray-900 hover:text-violetBrand-600 tracking-tight tabular-nums">0</button>
            </div>
            <div>
              <div class="text-[12.5px] text-gray-500 mb-1">Deleted msgs / Saved PFPs</div>
              <div class="text-[26px] font-semibold text-gray-900 tracking-tight tabular-nums"><span id="kpi-deleted">0</span> <span class="text-gray-300 font-normal">/</span> <span id="kpi-pfps">0</span></div>
            </div>
          </div>
        </div>

        <!-- Module 2: Command Usage Funnel -->
        <div class="card p-5">
          <div class="flex items-center gap-2 mb-5">
            <i data-lucide="sparkles" class="w-4 h-4 text-gray-500"></i>
            <h2 class="text-[14.5px] font-semibold text-gray-900">Command usage funnel</h2>
          </div>
          <div id="funnel-bars" class="space-y-4">
            <!-- Populated dynamically -->
          </div>
        </div>
      </div>

      <!-- ROW 2: Chat Sources & Media Formats (2-Column Donut Cards — 100% Real Data) -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <!-- Module 3: Chat Sources Donut -->
        <div class="card p-5">
          <div class="flex items-center gap-2 mb-4">
            <i data-lucide="messages-square" class="w-4 h-4 text-gray-500"></i>
            <h2 class="text-[14.5px] font-semibold text-gray-900">Chat sources</h2>
          </div>
          <div id="chat-source-empty" class="py-10 text-center text-[13px] text-gray-400">
            No chat activity recorded yet.
          </div>
          <div id="chat-source-content" class="hidden flex flex-col sm:flex-row items-center justify-center gap-8 py-2">
            <div class="w-36 h-36 relative shrink-0">
              <canvas id="chatSourceDonut"></canvas>
            </div>
            <div class="space-y-3 min-w-[180px]">
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-600"></span>Group chats</span>
                <span id="pct-group" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-200"></span>1-on-1 DMs</span>
                <span id="pct-dm" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-400"></span>Self chat</span>
                <span id="pct-self" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
            </div>
          </div>
        </div>

        <!-- Module 4: Media Format Breakdown Donut -->
        <div class="card p-5">
          <div class="flex items-center gap-2 mb-4">
            <i data-lucide="globe" class="w-4 h-4 text-gray-500"></i>
            <h2 class="text-[14.5px] font-semibold text-gray-900">Media &amp; feature mix</h2>
          </div>
          <div id="media-mix-empty" class="py-10 text-center text-[13px] text-gray-400">
            No media or feature usage recorded yet.
          </div>
          <div id="media-mix-content" class="hidden flex flex-col sm:flex-row items-center justify-center gap-8 py-2">
            <div class="w-36 h-36 relative shrink-0">
              <canvas id="mediaMixDonut"></canvas>
            </div>
            <div class="space-y-3 min-w-[180px]">
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-600"></span>Music &amp; Video</span>
                <span id="pct-media" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-400"></span>View-Once &amp; PFPs</span>
                <span id="pct-privacy" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
              <div class="flex items-center justify-between text-[13px]">
                <span class="flex items-center gap-2 text-gray-700"><span class="w-2.5 h-2.5 rounded-sm bg-violetBrand-200"></span>AI &amp; News</span>
                <span id="pct-ai" class="font-medium text-gray-500 tabular-nums">0%</span>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- ROW 3: Bottom Tabbed Analytics Card (Activity over time + Active Numbers/Commands List) -->
      <div class="card overflow-hidden">
        <div class="px-5 pt-2 border-b border-hairline flex items-center gap-6">
          <button onclick="switchAnalyticsSubtab('activity')" id="subtab-btn-activity" class="tab-underline active">Commands by time</button>
          <button onclick="switchAnalyticsSubtab('breakdown')" id="subtab-btn-breakdown" class="tab-underline">Command breakdown</button>
        </div>

        <div id="subtab-activity" class="p-5 grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div class="lg:col-span-2">
            <div class="flex items-center justify-between mb-3">
              <div class="flex items-center gap-2 text-[13.5px] font-semibold text-gray-800">
                <i data-lucide="clock" class="w-4 h-4 text-gray-500"></i>
                <span>Bot activity by time</span>
              </div>
              <div class="flex items-center gap-3 text-[11.5px] text-gray-500">
                <span class="flex items-center gap-1.5"><span class="w-2.5 h-1 rounded bg-violetBrand-600"></span>WhatsApp Commands</span>
                <span class="flex items-center gap-1.5"><span class="w-2.5 h-1 rounded bg-sky-500"></span>Vault Recoveries</span>
              </div>
            </div>
            <div id="activity-line-empty" class="h-56 flex flex-col items-center justify-center rounded-xl bg-canvas border border-hairline text-center px-4">
              <i data-lucide="bar-chart-2" class="w-7 h-7 text-gray-300 mb-2"></i>
              <div class="text-[13px] font-medium text-gray-500">No bot activity recorded yet</div>
              <div class="text-[12px] text-gray-400 mt-0.5">Send a command in WhatsApp (such as <code class="font-mono text-gray-600">.ping</code> or <code class="font-mono text-gray-600">.play</code>) to populate live graphs.</div>
            </div>
            <div id="activity-line-wrap" class="hidden h-56 w-full relative">
              <canvas id="activityLineChart"></canvas>
            </div>
          </div>

          <div class="border-t lg:border-t-0 lg:border-l border-hairline pt-4 lg:pt-0 lg:pl-5 flex flex-col justify-between">
            <div>
              <div class="flex items-center justify-between mb-3">
                <span class="text-[13.5px] font-semibold text-gray-800">Active lines &amp; health</span>
                <button onclick="navigate('numbers')" class="pill px-2.5 py-1 text-[11.5px] font-medium">Manage</button>
              </div>
              <div id="analytics-lines-summary" class="space-y-2.5 text-[12.5px]">
                <!-- Populated dynamically -->
              </div>
            </div>
            <div class="pt-4 mt-4 border-t border-hairline flex items-center justify-between text-[12px] text-gray-500">
              <span>Uptime: <strong id="analytics-uptime" class="text-gray-800 font-mono">0s</strong></span>
              <span id="analytics-ram" class="font-mono text-gray-700">-- MB</span>
            </div>
          </div>
        </div>

        <div id="subtab-breakdown" class="p-5 hidden">
          <div class="overflow-x-auto">
            <table class="w-full text-left text-[13px]">
              <thead>
                <tr class="border-b border-hairline text-gray-500 text-[12px]">
                  <th class="pb-2.5 font-medium">Command</th>
                  <th class="pb-2.5 font-medium">Category</th>
                  <th class="pb-2.5 font-medium">Executions</th>
                  <th class="pb-2.5 font-medium text-right">Status</th>
                </tr>
              </thead>
              <tbody id="analytics-command-table" class="divide-y divide-hairline">
                <!-- Populated dynamically -->
              </tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Floating Bottom Notice Bar (Only shown when WhatsApp is NOT connected yet) -->
      <div id="floating-notice-bar" class="hidden fixed bottom-4 left-1/2 lg:left-[calc(50%+124px)] -translate-x-1/2 z-20 max-w-[92vw]">
        <div class="bg-[#FDE047] border border-[#EAB308] text-gray-900 rounded-xl shadow-lg px-4 py-2.5 flex items-center gap-2.5 text-[12.5px] font-medium">
          <i data-lucide="alert-triangle" class="w-4 h-4 shrink-0 text-gray-900"></i>
          <span id="floating-notice-text">WhatsApp is not connected yet. Link a number to start collecting real data.</span>
          <button onclick="navigate('numbers')" class="underline font-semibold hover:opacity-75 whitespace-nowrap">Go to Connected Numbers</button>
          <button onclick="document.getElementById('floating-notice-bar').classList.add('hidden')" class="ml-1 text-gray-700 hover:text-gray-900">
            <i data-lucide="x" class="w-3.5 h-3.5"></i>
          </button>
        </div>
      </div>
    </main>

    <!-- ================= PAGE 2: DASHBOARD OVERVIEW ================= -->
    <main id="page-overview" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Operational Overview</h2>
          <p class="text-[13px] text-gray-500">Live connection health across WhatsApp, Telegram, Firebase database, and media engines.</p>
        </div>
        <div class="flex items-center gap-2">
          <button onclick="pollAll()" class="pill px-3 py-1.5 font-medium flex items-center gap-1.5">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh
          </button>
          <button onclick="openPairModal()" class="px-3.5 py-1.5 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold transition">
            + Link WhatsApp Number
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div class="card p-5">
          <div class="text-[12px] text-gray-500 mb-1">WhatsApp Engine</div>
          <div id="ov-wa-status" class="text-[20px] font-semibold text-gray-900 capitalize">--</div>
          <div id="ov-wa-user" class="text-[12px] text-gray-500 mt-1 font-mono truncate">Checking session...</div>
        </div>
        <div class="card p-5">
          <div class="text-[12px] text-gray-500 mb-1">Telegram Bot</div>
          <div id="ov-tg-status" class="text-[20px] font-semibold text-gray-900">Standby</div>
          <div class="text-[12px] text-gray-500 mt-1">Webhook at <code class="font-mono">/api/telegram</code></div>
        </div>
        <div class="card p-5">
          <div class="text-[12px] text-gray-500 mb-1">Database Sync</div>
          <div id="ov-db-mode" class="text-[20px] font-semibold text-gray-900">Local + Firebase</div>
          <div class="text-[12px] text-gray-500 mt-1">Multi-user &amp; per-number vaults</div>
        </div>
        <div class="card p-5">
          <div class="text-[12px] text-gray-500 mb-1">Server Uptime</div>
          <div id="ov-uptime" class="text-[20px] font-semibold text-gray-900 font-mono">0s</div>
          <div id="ov-memory" class="text-[12px] text-gray-500 mt-1 font-mono">-- MB</div>
        </div>
      </div>

      <!-- Setup Checklist & Quick Jump Cards -->
      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="card p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-[14.5px] font-semibold text-gray-900">Bot Readiness Checklist</h3>
            <span class="text-[12px] font-semibold text-violetBrand-600 bg-violetBrand-50 px-2 py-0.5 rounded-full">Production Ready</span>
          </div>
          <div class="divide-y divide-hairline text-[13px]">
            <div class="py-2.5 flex items-center justify-between">
              <span class="flex items-center gap-2 text-gray-700"><i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i> Signal Retry Cache (Fixes "Waiting for this message")</span>
              <span class="text-[11.5px] font-medium text-emerald-600">Active</span>
            </div>
            <div class="py-2.5 flex items-center justify-between">
              <span class="flex items-center gap-2 text-gray-700"><i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i> Anti-Spam &amp; Echo-Loop Shield</span>
              <span class="text-[11.5px] font-medium text-emerald-600">Active</span>
            </div>
            <div class="py-2.5 flex items-center justify-between">
              <span class="flex items-center gap-2 text-gray-700"><i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i> View-Once Direct Stream Decrypt &amp; ❤️ Reaction</span>
              <span class="text-[11.5px] font-medium text-emerald-600">Active</span>
            </div>
            <div class="py-2.5 flex items-center justify-between">
              <span class="flex items-center gap-2 text-gray-700"><i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i> DM Anti-Delete Vault Backup per Number</span>
              <button onclick="navigate('vault')" class="text-[12px] font-semibold text-violetBrand-600 hover:underline">Open Vault &rarr;</button>
            </div>
            <div class="py-2.5 flex items-center justify-between">
              <span class="flex items-center gap-2 text-gray-700"><i data-lucide="check-circle-2" class="w-4 h-4 text-emerald-500"></i> HD Profile Picture Saver (<code>.savepfp</code>)</span>
              <button onclick="navigate('pfps')" class="text-[12px] font-semibold text-violetBrand-600 hover:underline">Open Gallery &rarr;</button>
            </div>
          </div>
        </div>

        <div class="card p-5 space-y-3">
          <h3 class="text-[14.5px] font-semibold text-gray-900">Quick Navigation</h3>
          <p class="text-[12.5px] text-gray-500">Jump straight to any bot workflow.</p>
          <div class="grid grid-cols-2 gap-2.5 pt-1">
            <button onclick="navigate('numbers')" class="p-3.5 rounded-xl border border-hairline hover:border-violetBrand-200 hover:bg-violetBrand-50/40 text-left transition">
              <i data-lucide="smartphone" class="w-4 h-4 text-violetBrand-600 mb-2"></i>
              <div class="text-[13px] font-semibold text-gray-900">Pair WhatsApp</div>
              <div class="text-[11.5px] text-gray-500">8-digit code &amp; QR</div>
            </button>
            <button onclick="navigate('vault')" class="p-3.5 rounded-xl border border-hairline hover:border-violetBrand-200 hover:bg-violetBrand-50/40 text-left transition">
              <i data-lucide="archive" class="w-4 h-4 text-violetBrand-600 mb-2"></i>
              <div class="text-[13px] font-semibold text-gray-900">Deleted Vault</div>
              <div class="text-[11.5px] text-gray-500">Recovered DMs &amp; media</div>
            </button>
            <button onclick="navigate('rules')" class="p-3.5 rounded-xl border border-hairline hover:border-violetBrand-200 hover:bg-violetBrand-50/40 text-left transition">
              <i data-lucide="sliders-horizontal" class="w-4 h-4 text-violetBrand-600 mb-2"></i>
              <div class="text-[13px] font-semibold text-gray-900">Contact Rules</div>
              <div class="text-[11.5px] text-gray-500">Disable cmds per chat</div>
            </button>
            <button onclick="navigate('viewonce')" class="p-3.5 rounded-xl border border-hairline hover:border-violetBrand-200 hover:bg-violetBrand-50/40 text-left transition">
              <i data-lucide="eye" class="w-4 h-4 text-violetBrand-600 mb-2"></i>
              <div class="text-[13px] font-semibold text-gray-900">Saved View-Once</div>
              <div class="text-[11.5px] text-gray-500">Photos, videos &amp; audio</div>
            </button>
          </div>
        </div>
      </div>

      <!-- Live Recent Saved View-Once Strip right on Dashboard Overview -->
      <div class="card p-5 space-y-3">
        <div class="flex items-center justify-between">
          <div>
            <h3 class="text-[14.5px] font-semibold text-gray-900">Recent Saved View-Once</h3>
            <p class="text-[12px] text-gray-500">Decrypted View-Once media automatically backed up here and sent to your personal WhatsApp chat.</p>
          </div>
          <button onclick="navigate('viewonce')" class="pill px-3 py-1.5 text-[12px] font-semibold text-violetBrand-600">View All &rarr;</button>
        </div>
        <div id="overview-viewonce-strip" class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
          <div class="col-span-full py-6 text-center text-[12.5px] text-gray-400">No View-Once media saved yet.</div>
        </div>
      </div>
    </main>

    <!-- ================= PAGE 3: CONNECTED NUMBERS ================= -->
    <main id="page-numbers" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Connected WhatsApp Numbers</h2>
          <p class="text-[13px] text-gray-500">Link multiple WhatsApp lines under your account. Each number keeps its own Deleted Messages Vault, Saved PFPs, and Contact Rules.</p>
        </div>
        <button onclick="openPairModal()" class="px-4 py-2 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold flex items-center gap-1.5 transition">
          <i data-lucide="plus" class="w-4 h-4"></i> Link New Number
        </button>
      </div>

      <div id="numbers-grid" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"></div>

      <!-- Pairing & QR Card -->
      <div class="card p-6 space-y-5">
        <div id="serverless-mode-banner" class="hidden p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-[12.5px] text-amber-900">
          <strong>Serverless Hosting Mode (Vercel):</strong> The Web Dashboard, Telegram Webhook (<code class="font-mono">/api/telegram</code>), and Firebase Cloud Sync run natively here. Because serverless functions freeze after each HTTP request, deploy the 24/7 WhatsApp worker on <strong>Render, Railway, Fly.io, Koyeb, or Docker/VPS</strong> and optionally set <code class="font-mono">BOT_BACKEND_URL</code> in Vercel to manage it directly from this dashboard.
        </div>
        <div class="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 class="text-[15px] font-semibold text-gray-900">Connect WhatsApp Session</h3>
            <p class="text-[12.5px] text-gray-500">Pairs as an Android Companion for full View-Once capture. Use an 8-Digit Pairing Code or scan a QR Code.</p>
          </div>
          <button onclick="relinkAndroidCompanion()" class="pill px-3 py-1.5 text-[12px] font-semibold text-violetBrand-600 hover:bg-violetBrand-50 transition">
            Re-Link as Android Companion
          </button>
        </div>

        <div class="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div class="space-y-4">
            <div class="text-[12px] font-semibold uppercase tracking-wide text-gray-500">Method 1 — 8-Digit Pairing Code</div>
            <div class="flex gap-2">
              <input id="phone-input" type="text" placeholder="e.g. 2349167689200 (with country code)" class="flex-1 pill px-3 py-2 font-mono focus:outline-none focus:border-violetBrand-600" />
              <button id="btn-pair" onclick="requestPairingCode()" class="px-4 py-2 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold transition shrink-0">
                Get Code
              </button>
            </div>

            <div id="pairing-code-box" class="hidden p-4 rounded-xl bg-violetBrand-50 border border-violetBrand-200 text-center space-y-1.5">
              <div class="text-[12px] text-gray-600">WhatsApp &gt; Linked Devices &gt; Link with phone number:</div>
              <div id="display-pairing-code" class="text-[26px] font-mono font-bold tracking-[0.2em] text-violetBrand-700">----</div>
              <button onclick="copyPairingCode()" class="text-[12px] font-semibold text-violetBrand-600 hover:underline">Copy Pairing Code</button>
            </div>

            <div class="pt-3 border-t border-hairline">
              <button onclick="copySessionData()" class="text-[12.5px] font-semibold text-violetBrand-600 hover:underline flex items-center gap-1.5">
                <i data-lucide="copy" class="w-3.5 h-3.5"></i> Copy WA_SESSION_DATA for Cloud Deployment
              </button>
              <p class="text-[11.5px] text-gray-500 mt-1">Paste into Render, Railway, Fly.io, Vercel, or VPS Environment Variables as <code class="font-mono">WA_SESSION_DATA</code> to preserve your login across deploys.</p>
            </div>
          </div>

          <div class="space-y-3">
            <div class="text-[12px] font-semibold uppercase tracking-wide text-gray-500">Method 2 — QR Code Scanner</div>
            <div id="qr-container" class="min-h-[175px] rounded-xl bg-canvas border border-hairline flex flex-col items-center justify-center p-4 text-center">
              <i data-lucide="qr-code" class="w-8 h-8 text-gray-300 mb-2"></i>
              <p class="text-[12.5px] text-gray-500">Session is already linked or waiting for QR refresh.</p>
            </div>
          </div>
        </div>
      </div>
    </main>

    <!-- ================= PAGE 4: AUTOMATIONS ================= -->
    <main id="page-automations" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div>
        <h2 class="text-[18px] font-semibold text-gray-900">Bot Automations</h2>
        <p class="text-[13px] text-gray-500">Control real-time background protections and automatic media recovery behaviors.</p>
      </div>

      <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div class="card p-5 flex items-start justify-between gap-4">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <i data-lucide="shield-alert" class="w-4 h-4 text-violetBrand-600"></i>
              <h3 class="text-[14px] font-semibold text-gray-900">DM Anti-Delete Recovery</h3>
            </div>
            <p class="text-[12.5px] text-gray-500">Automatically recovers deleted texts, photos, videos &amp; voice notes in 1-on-1 DMs, forwards them to your private chat, and backs them up in your Deleted Messages Vault.</p>
          </div>
          <div id="toggle-antiDeleteDm" onclick="toggleAutomation('antiDeleteDm')" class="switch-track on shrink-0"><div class="switch-thumb"></div></div>
        </div>

        <div class="card p-5 flex items-start justify-between gap-4">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <i data-lucide="eye-off" class="w-4 h-4 text-violetBrand-600"></i>
              <h3 class="text-[14px] font-semibold text-gray-900">View-Once Auto-Save to Self Chat</h3>
            </div>
            <p class="text-[12.5px] text-gray-500">Pre-decrypts incoming View-Once photos/videos immediately upon arrival before tokens expire and delivers them privately to your "Message yourself" chat.</p>
          </div>
          <div id="toggle-autoSaveViewOnce" onclick="toggleAutomation('autoSaveViewOnce')" class="switch-track on shrink-0"><div class="switch-thumb"></div></div>
        </div>

        <div class="card p-5 flex items-start justify-between gap-4">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <i data-lucide="circle-dashed" class="w-4 h-4 text-violetBrand-600"></i>
              <h3 class="text-[14px] font-semibold text-gray-900">Auto-View WhatsApp Statuses</h3>
            </div>
            <p class="text-[12.5px] text-gray-500">Automatically marks incoming contact status stories as viewed in the background.</p>
          </div>
          <div id="toggle-autoViewStatus" onclick="toggleAutomation('autoViewStatus')" class="switch-track shrink-0"><div class="switch-thumb"></div></div>
        </div>

        <div class="card p-5 flex items-start justify-between gap-4">
          <div>
            <div class="flex items-center gap-2 mb-1">
              <i data-lucide="lock" class="w-4 h-4 text-emerald-600"></i>
              <h3 class="text-[14px] font-semibold text-gray-900">Anti-Spam &amp; Signal Retry Engine</h3>
            </div>
            <p class="text-[12.5px] text-gray-500">Always-on protection: deduplicates events, drops old offline catch-up bursts, stops echo loops, and satisfies Signal retry receipts so messages never get stuck loading.</p>
          </div>
          <span class="text-[11px] font-semibold px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200 shrink-0">Always On</span>
        </div>
      </div>
    </main>

    <!-- ================= PAGE 5: CONTACT RULES ================= -->
    <main id="page-rules" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div>
        <h2 class="text-[18px] font-semibold text-gray-900">Per-Contact Command Rules</h2>
        <p class="text-[13px] text-gray-500">Turn OFF specific bot commands for individual WhatsApp contacts or group chats under your currently selected phone line.</p>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="card p-5 space-y-4">
          <h3 class="text-[14.5px] font-semibold text-gray-900">Add or Update Contact Restriction</h3>
          <div>
            <label class="text-[12px] font-medium text-gray-600 block mb-1">WhatsApp Contact Phone or Group JID</label>
            <input id="rule-contact-jid" type="text" placeholder="e.g. 2348012345678 or 120363...@g.us" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-violetBrand-600" />
          </div>
          <div>
            <label class="text-[12px] font-medium text-gray-600 block mb-2">Commands to disable for this contact:</label>
            <div class="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[12.5px]">
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="play" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.play</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="spotify" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.spotify</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="video" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.video</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="tiktok" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.tiktok</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="movie" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.movie</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="apk" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.apk</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="ai" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.ai</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="save" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.save</span></label>
              <label class="flex items-center gap-2 p-2 rounded-lg border border-hairline hover:bg-canvas cursor-pointer"><input type="checkbox" value="savepfp" class="rule-cmd-check accent-violetBrand-600" /><span class="font-mono">.savepfp</span></label>
            </div>
          </div>
          <button onclick="saveContactRule()" class="px-4 py-2 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold transition">
            Save Contact Rule
          </button>
        </div>

        <div class="card p-5 space-y-3">
          <div class="flex items-center justify-between">
            <h3 class="text-[14.5px] font-semibold text-gray-900">Active Restrictions on Selected Line</h3>
            <span id="rules-line-label" class="text-[11.5px] font-mono text-gray-500"></span>
          </div>
          <div id="active-rules-list" class="space-y-2 text-[13px] text-gray-500">
            No contact restrictions configured yet.
          </div>
        </div>
      </div>
    </main>

    <!-- ================= PAGE 6A: SAVED VIEW-ONCE VAULT ================= -->
    <main id="page-viewonce" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Saved View-Once Media</h2>
          <p class="text-[13px] text-gray-500">Every incoming View-Once photo, video, and voice note — plus any item saved via ❤️ reaction or <code class="font-mono text-violetBrand-600">.save</code> — is decrypted and archived here permanently.</p>
        </div>
        <div class="flex items-center gap-2">
          <input id="viewonce-search" oninput="renderViewOnceItems()" type="text" placeholder="Filter by sender or caption..." class="pill px-3 py-1.5 w-52 focus:outline-none focus:border-violetBrand-600" />
          <button onclick="loadSavedViewOnce()" class="pill px-3 py-1.5 font-medium flex items-center gap-1.5">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh
          </button>
        </div>
      </div>

      <div id="viewonce-companion-banner" class="hidden card p-4 border-amber-200 bg-amber-50/70 flex flex-wrap items-center justify-between gap-3">
        <div class="space-y-0.5 max-w-2xl">
          <div class="text-[13px] font-semibold text-amber-900">WhatsApp Web-Chrome Session Detected — Re-Link for Full View-Once Capture</div>
          <p class="text-[12px] text-amber-800">WhatsApp's server withholds View-Once media encryption keys from legacy Chrome Web linked devices. Click <strong>Re-Link as Android Companion</strong> to pair as an Android companion (your Dashboard data, PFPs, and settings stay 100% intact).</p>
        </div>
        <button onclick="relinkAndroidCompanion()" class="px-3.5 py-2 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[12.5px] font-semibold shrink-0 transition">
          Re-Link as Android Companion
        </button>
      </div>

      <div id="viewonce-grid" class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4"></div>
    </main>

    <!-- ================= PAGE 6: DELETED MESSAGES VAULT ================= -->
    <main id="page-vault" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Deleted Messages &amp; View-Once Vault</h2>
          <p class="text-[13px] text-gray-500">Backup of deleted 1-on-1 DM messages and View-Once media saved under your selected WhatsApp line — always accessible even if WhatsApp shows them broken.</p>
        </div>
        <div class="flex items-center gap-2">
          <input id="vault-search" oninput="renderVaultMessages()" type="text" placeholder="Filter by sender or text..." class="pill px-3 py-1.5 w-52 focus:outline-none focus:border-violetBrand-600" />
          <button onclick="loadDeletedMessages()" class="pill px-3 py-1.5 font-medium flex items-center gap-1.5">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh
          </button>
        </div>
      </div>

      <div id="vault-list" class="space-y-3"></div>
    </main>

    <!-- ================= PAGE 7: SAVED PFPS GALLERY ================= -->
    <main id="page-pfps" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Saved Profile Pictures Gallery</h2>
          <p class="text-[13px] text-gray-500">High-resolution profile pictures saved via <code class="font-mono text-violetBrand-600">.savepfp</code>, <code class="font-mono text-violetBrand-600">.savepp</code>, or <code class="font-mono text-violetBrand-600">.pfp</code>.</p>
        </div>
        <div class="flex items-center gap-2">
          <input id="pfp-search" oninput="renderSavedPfps()" type="text" placeholder="Search phone number..." class="pill px-3 py-1.5 w-48 focus:outline-none focus:border-violetBrand-600" />
          <button onclick="loadSavedPfps()" class="pill px-3 py-1.5 font-medium flex items-center gap-1.5">
            <i data-lucide="refresh-cw" class="w-3.5 h-3.5"></i> Refresh
          </button>
        </div>
      </div>

      <div id="pfps-grid" class="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4"></div>
    </main>

    <!-- ================= PAGE 8: COMMANDS LIBRARY ================= -->
    <main id="page-commands" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 class="text-[18px] font-semibold text-gray-900">Bot Commands Library</h2>
          <p class="text-[13px] text-gray-500">Every command works in WhatsApp DMs, Group Chats, and Self Chat (View-Once saves always go straight to private chat).</p>
        </div>
        <input id="cmd-search" oninput="renderCommandsLibrary()" type="text" placeholder="Search commands..." class="pill px-3 py-1.5 w-56 focus:outline-none focus:border-violetBrand-600" />
      </div>

      <div id="commands-grid" class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4"></div>
    </main>

    <!-- ================= PAGE 9: ACCOUNT & SETTINGS ================= -->
    <main id="page-settings" class="page-view hidden px-3 lg:px-4 py-4 space-y-4 w-full">
      <div>
        <h2 class="text-[18px] font-semibold text-gray-900">Account &amp; Database Settings</h2>
        <p class="text-[13px] text-gray-500">Manage your Gmail account, Firebase cloud sync status, and Vercel deployment session export.</p>
      </div>

      <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <div class="card p-5 space-y-4">
          <h3 class="text-[14.5px] font-semibold text-gray-900">Signed-In Account</h3>
          <div class="flex items-center gap-3 p-3.5 rounded-xl bg-canvas border border-hairline">
            <div id="settings-avatar" class="w-10 h-10 rounded-full bg-violetBrand-100 text-violetBrand-700 font-bold flex items-center justify-center uppercase">AD</div>
            <div class="min-w-0 flex-1">
              <div id="settings-name" class="text-[14px] font-semibold text-gray-900 truncate">Administrator</div>
              <div id="settings-email" class="text-[12.5px] text-gray-500 font-mono truncate">admin@omnibot.io</div>
            </div>
          </div>
          <div class="flex flex-wrap gap-2">
            <button onclick="openAuthModal()" class="px-4 py-2 rounded-[9px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold">Switch / Sign In Account</button>
            <button onclick="signOutUser()" class="pill px-4 py-2 font-medium">Sign Out</button>
          </div>
        </div>

        <div class="card p-5 space-y-4">
          <h3 class="text-[14.5px] font-semibold text-gray-900">Firebase &amp; Vercel Persistence</h3>
          <div class="space-y-2 text-[13px]">
            <div class="flex justify-between py-1.5 border-b border-hairline">
              <span class="text-gray-500">Storage Mode</span>
              <span id="settings-firebase-mode" class="font-mono font-semibold text-violetBrand-600">local-json</span>
            </div>
            <div class="flex justify-between py-1.5 border-b border-hairline">
              <span class="text-gray-500">Bot Prefix</span>
              <span class="font-mono font-semibold text-gray-800">${config.botPrefix}</span>
            </div>
            <div class="flex justify-between py-1.5">
              <span class="text-gray-500">AI Engine</span>
              <span class="font-mono text-gray-800">${config.aiProvider.toUpperCase()} (${config.aiModel})</span>
            </div>
          </div>
          <p class="text-[12px] text-gray-500">Set <code class="font-mono">FIREBASE_DATABASE_URL</code> in your <code class="font-mono">.env</code> or Vercel Environment Variables to mirror all user accounts, linked numbers, deleted messages, and saved PFPs to Firebase Realtime Database automatically.</p>
          <button onclick="copySessionData()" class="pill px-3.5 py-2 font-medium inline-flex items-center gap-1.5">
            <i data-lucide="copy" class="w-3.5 h-3.5 text-violetBrand-600"></i> Copy WA_SESSION_DATA
          </button>
        </div>
      </div>
    </main>
  </div>

  <!-- ================= MODAL: LINK NEW NUMBER ================= -->
  <div id="pair-modal" class="fixed inset-0 bg-black/35 backdrop-blur-[2px] z-50 flex items-center justify-center p-4 hidden">
    <div class="bg-white border border-hairline rounded-2xl w-full max-w-sm p-6 space-y-4 shadow-xl">
      <div class="flex items-center justify-between">
        <h3 class="text-[15px] font-semibold text-gray-900">Link New WhatsApp Number</h3>
        <button onclick="closePairModal()" class="text-gray-400 hover:text-gray-600"><i data-lucide="x" class="w-4 h-4"></i></button>
      </div>
      <p class="text-[12.5px] text-gray-500">Add a phone line to your account (e.g. a number ending in 65) so its Deleted Messages Vault, Saved PFPs, and Contact Rules stay organized separately.</p>
      <div class="space-y-3">
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Phone Number (with country code)</label>
          <input id="new-number-phone" type="text" placeholder="e.g. 2348012345665" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-violetBrand-600" />
        </div>
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Display Label</label>
          <input id="new-number-label" type="text" placeholder="e.g. Work Line (...65)" class="w-full pill px-3 py-2 focus:outline-none focus:border-violetBrand-600" />
        </div>
      </div>
      <button onclick="submitNewNumber()" class="w-full py-2.5 rounded-[10px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold transition">
        Add Number &amp; Open Pairing
      </button>
    </div>
  </div>

  <!-- ================= MODAL: GMAIL + PASSWORD AUTH ================= -->
  <div id="auth-modal" class="fixed inset-0 bg-black/35 backdrop-blur-[2px] z-50 flex items-center justify-center p-4 hidden">
    <div class="bg-white border border-hairline rounded-2xl w-full max-w-sm p-6 space-y-4 shadow-xl">
      <div class="flex items-center justify-between">
        <h3 id="auth-title" class="text-[15px] font-semibold text-gray-900">Sign In with Gmail</h3>
        <button onclick="closeAuthModal()" class="text-gray-400 hover:text-gray-600"><i data-lucide="x" class="w-4 h-4"></i></button>
      </div>
      <p class="text-[12.5px] text-gray-500">Sign in to manage multiple linked WhatsApp numbers and per-contact command settings.</p>
      <div id="auth-error" class="hidden text-[12px] text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-3 py-2"></div>
      <div class="space-y-3">
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Gmail Address</label>
          <input id="auth-email" type="email" placeholder="you@gmail.com" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-violetBrand-600" />
        </div>
        <div>
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Password</label>
          <input id="auth-password" type="password" placeholder="Minimum 6 characters" class="w-full pill px-3 py-2 font-mono focus:outline-none focus:border-violetBrand-600" />
        </div>
        <div id="auth-name-wrap" class="hidden">
          <label class="text-[12px] font-medium text-gray-700 block mb-1">Display Name</label>
          <input id="auth-name" type="text" placeholder="Your name" class="w-full pill px-3 py-2 focus:outline-none focus:border-violetBrand-600" />
        </div>
      </div>
      <button id="btn-auth-submit" onclick="submitAuth()" class="w-full py-2.5 rounded-[10px] bg-violetBrand-600 hover:bg-violetBrand-700 text-white text-[13px] font-semibold transition">
        Sign In
      </button>
      <div class="text-center text-[12.5px] text-gray-500">
        <span id="auth-toggle-label">Don't have an account?</span>
        <button id="auth-toggle-btn" onclick="toggleAuthMode()" class="text-violetBrand-600 font-semibold hover:underline ml-1">Create account</button>
      </div>
    </div>
  </div>

  <!-- ================= MODAL: PFP LIGHTBOX ================= -->
  <div id="pfp-lightbox" onclick="this.classList.add('hidden')" class="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4 hidden">
    <div onclick="event.stopPropagation()" class="bg-white rounded-2xl max-w-md w-full overflow-hidden shadow-2xl">
      <img id="lightbox-img" src="" alt="Profile Picture" class="w-full max-h-[65vh] object-contain bg-gray-100" />
      <div class="p-4 flex items-center justify-between">
        <div>
          <div id="lightbox-title" class="text-[14px] font-semibold text-gray-900 font-mono"></div>
          <div id="lightbox-date" class="text-[12px] text-gray-500"></div>
        </div>
        <a id="lightbox-download" href="#" download="pfp.jpg" class="px-3.5 py-2 rounded-lg bg-violetBrand-600 text-white text-[12.5px] font-semibold hover:bg-violetBrand-700">Download HD</a>
      </div>
    </div>
  </div>

  <!-- ================= TOAST NOTIFICATION ================= -->
  <div id="toast" class="fixed top-5 right-5 z-50 hidden bg-gray-900 text-white text-[12.5px] font-medium px-4 py-2.5 rounded-xl shadow-lg"></div>

  <script>
    const PAGE_TITLES = {
      analytics: 'Analytics',
      overview: 'Dashboard',
      numbers: 'Connected Numbers',
      automations: 'Automations',
      rules: 'Contact Rules',
      viewonce: 'Saved View-Once',
      vault: 'Deleted Messages',
      pfps: 'Saved PFPs',
      commands: 'Commands',
      settings: 'Account & Settings',
    };

    const COMMANDS_CATALOG = [
      { cmd: '.play <song>', cat: 'Music', desc: 'Download 320kbps MP3 audio via JioSaavn or YouTube.' },
      { cmd: '.spotify <link>', cat: 'Music', desc: 'Resolve exact Spotify track via oEmbed & download official audio.' },
      { cmd: '.video <link>', cat: 'Video', desc: 'Universal video downloader for YouTube and social links.' },
      { cmd: '.tiktok <link>', cat: 'Video', desc: 'Download TikTok videos without watermark.' },
      { cmd: '.ig <link>', cat: 'Video', desc: 'Download Instagram Reels and video posts.' },
      { cmd: '.fb <link>', cat: 'Video', desc: 'Download Facebook videos in HD.' },
      { cmd: '.x <link>', cat: 'Video', desc: 'Download X / Twitter videos.' },
      { cmd: '.movie <title>', cat: 'Movies & Apps', desc: 'Search YTS movies and fetch magnet download links.' },
      { cmd: '.apk <name>', cat: 'Movies & Apps', desc: 'Search and download Android APK files.' },
      { cmd: '.save', cat: 'Privacy', desc: 'Reply to any View-Once photo/video (or react with ❤️) to save it to your private chat.' },
      { cmd: '.savepfp [@user]', cat: 'Privacy', desc: 'Fetch HD profile picture of any contact & back it up to your Dashboard gallery.' },
      { cmd: '.ai <question>', cat: 'AI & News', desc: 'Chat with the configured AI assistant (Grok / OpenRouter / Gemini).' },
      { cmd: '.news [topic]', cat: 'AI & News', desc: 'Get latest breaking news headlines by category.' },
      { cmd: '.lock / .unlock', cat: 'Groups', desc: 'Restrict or open WhatsApp group messaging (Admins only).' },
      { cmd: '.kick @member', cat: 'Groups', desc: 'Remove a member from a WhatsApp group (Admins only).' },
      { cmd: '.ping / .help', cat: 'System', desc: 'Check live bot latency, memory, uptime, and full command menu.' },
    ];

    let currentUser = JSON.parse(localStorage.getItem('omni_user') || 'null');
    let currentNumber = localStorage.getItem('omni_active_number') || '';
    let analyticsNumberFilter = '';
    let isRegisterMode = false;
    let cachedNumbers = [];
    let cachedViewOnce = [];
    let cachedVault = [];
    let cachedPfps = [];
    let latestAdminStats = null;
    let latestConfig = { antiDeleteDm: true, autoSaveViewOnce: true, autoViewStatus: false };
    let charts = {};

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.classList.remove('hidden');
      clearTimeout(window._toastTimer);
      window._toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
    }

    function toggleMobileSidebar(open) {
      const sb = document.getElementById('sidebar');
      const bd = document.getElementById('mobile-backdrop');
      if (open) {
        sb.classList.remove('-translate-x-full');
        bd.classList.remove('hidden');
      } else {
        sb.classList.add('-translate-x-full');
        bd.classList.add('hidden');
      }
    }

    function navigate(page, updateHash = true) {
      if (!PAGE_TITLES[page]) page = 'analytics';
      document.querySelectorAll('.page-view').forEach(p => p.classList.add('hidden'));
      document.getElementById('page-' + page)?.classList.remove('hidden');

      document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
      document.getElementById('nav-' + page)?.classList.add('active');

      document.getElementById('page-title').textContent = PAGE_TITLES[page];
      if (updateHash && window.location.hash !== '#' + page) {
        window.location.hash = page;
      }

      toggleMobileSidebar(false);
      if (page === 'analytics') loadRealAnalytics();
      if (page === 'overview') loadSavedViewOnce();
      if (page === 'viewonce') loadSavedViewOnce();
      if (page === 'vault') loadDeletedMessages();
      if (page === 'pfps') loadSavedPfps();
      if (page === 'commands') renderCommandsLibrary();
      if (page === 'rules') renderActiveContactRules();
      lucide.createIcons();
    }

    window.addEventListener('hashchange', () => {
      const hashPage = (window.location.hash || '#analytics').replace('#', '');
      navigate(hashPage, false);
    });

    function switchAnalyticsSubtab(tab) {
      document.getElementById('subtab-activity').classList.toggle('hidden', tab !== 'activity');
      document.getElementById('subtab-breakdown').classList.toggle('hidden', tab !== 'breakdown');
      document.getElementById('subtab-btn-activity').classList.toggle('active', tab === 'activity');
      document.getElementById('subtab-btn-breakdown').classList.toggle('active', tab === 'breakdown');
      if (tab === 'breakdown') renderAnalyticsCommandRows();
    }

    let latestAnalytics = null;

    function initCharts() {
      const violetPalette = ['#631BFF', '#D4C2FF', '#9B72FF'];

      charts.source = new Chart(document.getElementById('chatSourceDonut'), {
        type: 'doughnut',
        data: {
          labels: ['Group chats', '1-on-1 DMs', 'Self chat'],
          datasets: [{ data: [0, 0, 0], backgroundColor: violetPalette, borderWidth: 0 }]
        },
        options: { responsive: true, maintainAspectRatio: false, cutout: '66%', plugins: { legend: { display: false } } }
      });

      charts.mix = new Chart(document.getElementById('mediaMixDonut'), {
        type: 'doughnut',
        data: {
          labels: ['Music & Video', 'View-Once & PFPs', 'AI & News'],
          datasets: [{ data: [0, 0, 0], backgroundColor: ['#631BFF', '#9B72FF', '#D4C2FF'], borderWidth: 0 }]
        },
        options: { responsive: true, maintainAspectRatio: false, cutout: '66%', plugins: { legend: { display: false } } }
      });

      charts.line = new Chart(document.getElementById('activityLineChart'), {
        type: 'line',
        data: {
          labels: [],
          datasets: [
            {
              label: 'WhatsApp Commands',
              data: [],
              borderColor: '#631BFF',
              backgroundColor: 'rgba(99, 27, 255, 0.08)',
              fill: true,
              tension: 0.35,
              borderWidth: 2,
              pointRadius: 2.5,
            },
            {
              label: 'Vault Recoveries',
              data: [],
              borderColor: '#0EA5E9',
              backgroundColor: 'rgba(14, 165, 233, 0.05)',
              fill: true,
              tension: 0.35,
              borderWidth: 2,
              pointRadius: 2.5,
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          plugins: { legend: { display: false } },
          scales: {
            x: { grid: { display: false }, ticks: { color: '#9CA3AF', font: { size: 11 } } },
            y: { beginAtZero: true, grid: { color: '#F1F3F6' }, ticks: { color: '#9CA3AF', font: { size: 11 }, precision: 0 } }
          }
        }
      });
    }

    function onAnalyticsNumberFilterChanged(val) {
      analyticsNumberFilter = val || '';
      loadRealAnalytics();
    }

    async function loadRealAnalytics() {
      try {
        const range = document.getElementById('filter-range')?.value || '30d';
        const phone = analyticsNumberFilter || '';
        const chatType = document.getElementById('filter-chat-type')?.value || 'all';
        const feature = document.getElementById('filter-feature')?.value || 'all';
        const qs = new URLSearchParams({ range, phoneNumber: phone, chatType, feature });
        const res = await fetch('/api/analytics?' + qs.toString());
        const data = await res.json();
        if (!data.analytics) return;
        latestAnalytics = data.analytics;
        renderRealAnalytics(latestAnalytics);
      } catch (_) {}
    }

    function renderRealAnalytics(a) {
      // KPIs (100% real counts)
      document.getElementById('kpi-commands').textContent = (a.totalCommands || 0).toLocaleString();
      document.getElementById('kpi-lines').textContent = (a.linkedNumbersCount || 0).toLocaleString();
      document.getElementById('kpi-viewonce').textContent = (a.totalSavedViewOnce || 0).toLocaleString();
      document.getElementById('kpi-deleted').textContent = (a.totalDeletedVaulted || 0).toLocaleString();
      document.getElementById('kpi-pfps').textContent = (a.totalSavedPfps || 0).toLocaleString();

      document.getElementById('badge-viewonce').textContent = a.totalSavedViewOnce || 0;
      document.getElementById('badge-vault').textContent = a.totalDeletedVaulted || 0;
      document.getElementById('badge-pfps').textContent = a.totalSavedPfps || 0;

      // Funnel (real data only — clean empty state when no events)
      const funnelEl = document.getElementById('funnel-bars');
      if (!a.hasData) {
        funnelEl.innerHTML = '<div class="py-8 text-center text-[13px] text-gray-400">No command activity recorded yet.</div>';
      } else {
        const rows = [
          { label: 'Music & Video downloads', count: a.mediaMix.media || 0, pct: a.mediaMix.mediaPct || 0 },
          { label: 'View-Once, Vault & PFPs', count: a.mediaMix.privacy || 0, pct: a.mediaMix.privacyPct || 0 },
          { label: 'AI Assistant & News', count: a.mediaMix.ai || 0, pct: a.mediaMix.aiPct || 0 },
        ];
        funnelEl.innerHTML = rows.map(r => \`
          <div>
            <div class="flex items-center justify-between text-[12.5px] mb-1.5">
              <span class="text-gray-700 font-medium">\${r.label}</span>
              <span class="text-gray-500 font-medium tabular-nums">\${r.pct}% (\${r.count})</span>
            </div>
            <div class="w-full h-2.5 bg-gray-100 rounded-full overflow-hidden">
              <div class="h-full bg-violetBrand-600 rounded-full transition-all duration-300" style="width: \${r.pct}%"></div>
            </div>
          </div>
        \`).join('');
      }

      // Chat sources donut (resize AFTER un-hiding so Chart.js never draws at 0x0!)
      const hasChatData = a.hasData && (a.chatSources.group + a.chatSources.dm + a.chatSources.self > 0);
      document.getElementById('chat-source-empty').classList.toggle('hidden', hasChatData);
      document.getElementById('chat-source-content').classList.toggle('hidden', !hasChatData);
      if (hasChatData && charts.source) {
        document.getElementById('pct-group').textContent = a.chatSources.groupPct + '%';
        document.getElementById('pct-dm').textContent = a.chatSources.dmPct + '%';
        document.getElementById('pct-self').textContent = a.chatSources.selfPct + '%';
        charts.source.data.datasets[0].data = [a.chatSources.group, a.chatSources.dm, a.chatSources.self];
        requestAnimationFrame(() => { charts.source.resize(); charts.source.update(); });
      }

      // Media mix donut (resize AFTER un-hiding!)
      const hasMixData = a.hasData && (a.mediaMix.media + a.mediaMix.privacy + a.mediaMix.ai > 0);
      document.getElementById('media-mix-empty').classList.toggle('hidden', hasMixData);
      document.getElementById('media-mix-content').classList.toggle('hidden', !hasMixData);
      if (hasMixData && charts.mix) {
        document.getElementById('pct-media').textContent = a.mediaMix.mediaPct + '%';
        document.getElementById('pct-privacy').textContent = a.mediaMix.privacyPct + '%';
        document.getElementById('pct-ai').textContent = a.mediaMix.aiPct + '%';
        charts.mix.data.datasets[0].data = [a.mediaMix.media, a.mediaMix.privacy, a.mediaMix.ai];
        requestAnimationFrame(() => { charts.mix.resize(); charts.mix.update(); });
      }

      // Activity line chart (resize AFTER un-hiding!)
      const hasTimelineData = a.hasData && (a.timeline.commands.some(v => v > 0) || a.timeline.vaults.some(v => v > 0));
      document.getElementById('activity-line-empty').classList.toggle('hidden', hasTimelineData);
      document.getElementById('activity-line-wrap').classList.toggle('hidden', !hasTimelineData);
      if (hasTimelineData && charts.line) {
        charts.line.data.labels = a.timeline.labels;
        charts.line.data.datasets[0].data = a.timeline.commands;
        charts.line.data.datasets[1].data = a.timeline.vaults;
        requestAnimationFrame(() => { charts.line.resize(); charts.line.update(); });
      }

      renderAnalyticsCommandRows();
    }

    function renderAnalyticsCommandRows() {
      const q = (document.getElementById('analytics-search')?.value || '').toLowerCase();
      const breakdown = latestAnalytics?.commandBreakdown || {};
      const tbody = document.getElementById('analytics-command-table');
      if (!tbody) return;

      const filtered = COMMANDS_CATALOG.filter(c => c.cmd.toLowerCase().includes(q) || c.cat.toLowerCase().includes(q));
      tbody.innerHTML = filtered.map(c => {
        const baseName = c.cmd.split(' ')[0].replace('.', '');
        const count = breakdown[baseName] || 0;
        return \`
          <tr class="hover:bg-canvas">
            <td class="py-2.5 font-mono font-medium text-gray-900">\${c.cmd}</td>
            <td class="py-2.5 text-gray-600">\${c.cat}</td>
            <td class="py-2.5 font-mono text-gray-800">\${count}</td>
            <td class="py-2.5 text-right"><span class="text-[11px] font-semibold px-2 py-0.5 rounded-full \${count > 0 ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-gray-100 text-gray-500'}">\${count > 0 ? 'Used' : 'No runs'}</span></td>
          </tr>
        \`;
      }).join('');
    }

    async function pollAll() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();
        window.sessionData = data.sessionBase64;
        latestConfig = data.config || latestConfig;

        // Status pill
        const pill = document.getElementById('live-status-pill');
        const txt = document.getElementById('live-status-text');
        if (data.status === 'connected') {
          pill.className = 'hidden sm:inline-flex items-center gap-1.5 text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200';
          txt.textContent = 'WhatsApp Online';
        } else if (data.status === 'connecting') {
          pill.className = 'hidden sm:inline-flex items-center gap-1.5 text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200';
          txt.textContent = 'Connecting...';
        } else {
          pill.className = 'hidden sm:inline-flex items-center gap-1.5 text-[11.5px] font-medium px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200';
          txt.textContent = 'Awaiting Pair';
        }

        // Overview stats
        document.getElementById('ov-wa-status').textContent = data.status || 'disconnected';
        document.getElementById('ov-wa-user').textContent = data.user?.id ? '+' + data.user.id.split(':')[0] + ' (' + (data.user.name || 'Bot') + ')' : 'Not paired yet';
        document.getElementById('ov-tg-status').textContent = data.telegramConfigured ? 'Connected' : 'Standby';
        document.getElementById('ov-db-mode').textContent = data.firebaseMode === 'firebase-cloud' ? 'Firebase Cloud' : 'Local JSON + Ready';
        document.getElementById('settings-firebase-mode').textContent = data.firebaseMode || 'local-json';
        if (data.stats) {
          document.getElementById('ov-uptime').textContent = data.stats.uptimeFormatted;
          document.getElementById('ov-memory').textContent = data.stats.memoryUsageMb?.formatted || '--';
          document.getElementById('analytics-uptime').textContent = data.stats.uptimeFormatted;
          document.getElementById('analytics-ram').textContent = data.stats.memoryUsageMb?.formatted || '--';
        }

        // Automations switches
        ['antiDeleteDm', 'autoSaveViewOnce', 'autoViewStatus'].forEach(k => {
          const sw = document.getElementById('toggle-' + k);
          if (sw) sw.classList.toggle('on', Boolean(latestConfig[k]));
        });

        // Pre-fill phone input from WA_PHONE_NUMBER env var if user hasn't typed anything yet
        const phoneInputEl = document.getElementById('phone-input');
        if (phoneInputEl && !phoneInputEl.value && data.defaultPhoneNumber) {
          phoneInputEl.value = data.defaultPhoneNumber;
        }

        // QR & Pairing
        if (data.qrDataUrl) {
          document.getElementById('qr-container').innerHTML = \`
            <img src="\${data.qrDataUrl}" alt="WhatsApp QR" class="w-40 h-40 rounded-xl border border-hairline shadow-sm" />
            <p class="text-[11.5px] text-gray-500 mt-2">Scan in WhatsApp &gt; Linked Devices</p>
          \`;
        }
        if (data.latestPairingCode) {
          document.getElementById('display-pairing-code').textContent = data.latestPairingCode;
          document.getElementById('pairing-code-box').classList.remove('hidden');
        } else {
          document.getElementById('pairing-code-box')?.classList.add('hidden');
        }

        // Show View-Once Android Companion upgrade banner if session was paired as legacy Chrome Web or stubs were seen
        const needsAndroidRelink = data.status === 'connected' && (data.pairedProfile === 'legacy-chrome' || data.pairedProfile === 'chrome' || (data.viewOnceStubCount || 0) > 0);
        document.getElementById('viewonce-companion-banner')?.classList.toggle('hidden', !needsAndroidRelink);

        // Show serverless hosting notice if running standalone on Vercel without a linked 24/7 BOT_BACKEND_URL worker
        document.getElementById('serverless-mode-banner')?.classList.toggle('hidden', !(data.isServerless && !data.backendProxyActive));

        // Show bottom bar ONLY if WhatsApp is disconnected (never show fake demo notice)
        document.getElementById('floating-notice-bar')?.classList.toggle('hidden', data.status === 'connected');

        await loadNumbers();
        await loadRealAnalytics();
        await loadSavedViewOnce();
        updateSetupProgress();
      } catch (_) {}
    }

    function updateSetupProgress() {
      let done = 3;
      if (cachedNumbers.length > 0) done++;
      if (currentUser) done++;
      const pct = Math.min(100, Math.round((done / 5) * 100));
      document.getElementById('setup-progress-bar').style.width = pct + '%';
      document.getElementById('setup-progress-label').textContent = pct + '% completed';
    }

    async function loadNumbers() {
      const uid = currentUser?.uid || 'admin_default';
      try {
        const res = await fetch('/api/numbers?userId=' + encodeURIComponent(uid));
        const data = await res.json();
        if (!data.numbers) return;
        cachedNumbers = data.numbers;

        document.getElementById('badge-numbers').textContent = cachedNumbers.length;

        const headerSel = document.getElementById('header-number-select');
        const filterSel = document.getElementById('filter-number');
        const grid = document.getElementById('numbers-grid');
        const summary = document.getElementById('analytics-lines-summary');

        headerSel.innerHTML = '';
        filterSel.innerHTML = '<option value="">All numbers</option>';

        cachedNumbers.forEach((n, idx) => {
          if (!currentNumber && idx === 0) currentNumber = n.phoneNumber;
          const opt1 = new Option(\`+\${n.phoneNumber}\`, n.phoneNumber, false, currentNumber === n.phoneNumber);
          headerSel.add(opt1);
          const opt2 = new Option(\`\${n.label || '+' + n.phoneNumber}\`, n.phoneNumber, false, analyticsNumberFilter === n.phoneNumber);
          filterSel.add(opt2);
        });
        filterSel.value = analyticsNumberFilter;

        if (cachedNumbers.length === 0) {
          headerSel.innerHTML = '<option value="">No number linked</option>';
        }

        grid.innerHTML = cachedNumbers.map(n => \`
          <div class="card p-5 flex flex-col justify-between space-y-4">
            <div class="flex items-start justify-between gap-2">
              <div>
                <div class="text-[14.5px] font-semibold text-gray-900 font-mono">+\${n.phoneNumber}</div>
                <div class="text-[12.5px] text-gray-500">\${n.label || 'WhatsApp Line'}</div>
              </div>
              <span class="text-[11px] font-semibold px-2 py-0.5 rounded-full \${n.status === 'connected' ? 'bg-emerald-50 text-emerald-700 border border-emerald-200' : 'bg-amber-50 text-amber-700 border border-amber-200'}">
                \${n.status}
              </span>
            </div>
            <div class="space-y-1.5 text-[12px] text-gray-600 pt-2 border-t border-hairline">
              <div class="flex justify-between"><span>Deleted Messages Vault</span><button onclick="onNumberChanged('\${n.phoneNumber}');navigate('vault')" class="text-violetBrand-600 font-semibold hover:underline">Open</button></div>
              <div class="flex justify-between"><span>Saved PFPs Gallery</span><button onclick="onNumberChanged('\${n.phoneNumber}');navigate('pfps')" class="text-violetBrand-600 font-semibold hover:underline">View</button></div>
              <div class="flex justify-between"><span>Contact Rules</span><button onclick="onNumberChanged('\${n.phoneNumber}');navigate('rules')" class="text-violetBrand-600 font-semibold hover:underline">Configure</button></div>
            </div>
          </div>
        \`).join('') || '<div class="card p-6 text-[13px] text-gray-500 col-span-full text-center">No WhatsApp numbers linked yet. Click "+ Link New Number" above to connect your first line.</div>';

        summary.innerHTML = cachedNumbers.slice(0, 4).map(n => \`
          <div class="flex items-center justify-between p-2.5 rounded-lg bg-canvas border border-hairline">
            <div class="min-w-0">
              <div class="font-mono font-semibold text-gray-900 truncate">+\${n.phoneNumber}</div>
              <div class="text-[11px] text-gray-500 truncate">\${n.label || 'WhatsApp Line'}</div>
            </div>
            <span class="text-[11px] font-semibold \${n.status === 'connected' ? 'text-emerald-600' : 'text-amber-600'}">\${n.status}</span>
          </div>
        \`).join('') || '<div class="text-gray-400">No linked numbers yet.</div>';

        renderActiveContactRules();
      } catch (_) {}
    }

    async function relinkAndroidCompanion() {
      if (!confirm('Reset the current WhatsApp companion link and re-pair in Android Companion mode for full View-Once media decryption? Your Dashboard data, saved PFPs, and settings will NOT be deleted.')) {
        return;
      }
      showToast('Resetting WhatsApp session for Android Companion pairing...');
      try {
        const res = await fetch('/api/whatsapp/relink', { method: 'POST' });
        const data = await res.json();
        if (data.success) {
          showToast('Session reset! Enter your phone number or scan QR to pair.');
          navigate('numbers');
          setTimeout(fetchStatus, 1800);
        } else {
          showToast('Re-link failed: ' + (data.error || 'Unknown error'));
        }
      } catch (e) {
        showToast('Network error resetting session.');
      }
    }

    function onNumberChanged(num) {
      if (num !== undefined) currentNumber = num;
      localStorage.setItem('omni_active_number', currentNumber);
      document.getElementById('header-number-select').value = currentNumber;
      loadSavedViewOnce();
      loadDeletedMessages();
      loadSavedPfps();
      renderActiveContactRules();
    }

    async function loadSavedViewOnce() {
      try {
        const res = await fetch('/api/view-once?phoneNumber=' + encodeURIComponent(currentNumber || ''));
        const data = await res.json();
        cachedViewOnce = data.items || [];
        renderViewOnceItems();
      } catch (_) {}
    }

    function renderViewOnceItems() {
      const grid = document.getElementById('viewonce-grid');
      if (!grid) return;
      const q = (document.getElementById('viewonce-search')?.value || '').toLowerCase();
      const filtered = cachedViewOnce.filter(v =>
        (v.senderNumber || '').toLowerCase().includes(q) ||
        (v.caption || '').toLowerCase().includes(q) ||
        (v.mediaType || '').toLowerCase().includes(q)
      );

      if (filtered.length === 0) {
        grid.innerHTML = \`
          <div class="card p-10 text-center col-span-full">
            <i data-lucide="eye" class="w-9 h-9 text-violetBrand-400 mx-auto mb-2.5"></i>
            <div class="text-[14.5px] font-semibold text-gray-900">No View-Once Media Saved Yet</div>
            <p class="text-[12.5px] text-gray-500 max-w-md mx-auto mt-1">New View-Once photos, videos, and voice notes sent to +\${currentNumber || 'your number'} are automatically decrypted and saved here — and delivered to your personal WhatsApp chat.</p>
          </div>
        \`;
        lucide.createIcons();
        return;
      }

      grid.innerHTML = filtered.map((v, idx) => {
        let mediaHtml = '';
        let dlExt = 'jpg';
        let dataMime = 'image/jpeg';
        if (v.mediaType === 'image') {
          mediaHtml = \`<div onclick="openViewOnceLightbox(\${idx})" class="aspect-video bg-gray-100 overflow-hidden cursor-pointer"><img src="data:image/jpeg;base64,\${v.mediaBase64}" class="w-full h-full object-cover hover:scale-105 transition duration-200" alt="View-Once Photo" /></div>\`;
        } else if (v.mediaType === 'video') {
          dlExt = 'mp4';
          dataMime = 'video/mp4';
          mediaHtml = \`<div class="aspect-video bg-black flex items-center justify-center"><video src="data:video/mp4;base64,\${v.mediaBase64}" controls class="w-full h-full"></video></div>\`;
        } else {
          dlExt = 'ogg';
          dataMime = 'audio/ogg';
          mediaHtml = \`<div class="p-4 bg-canvas flex items-center justify-center"><audio src="data:audio/ogg;base64,\${v.mediaBase64}" controls class="w-full"></audio></div>\`;
        }

        return \`
          <div class="card overflow-hidden flex flex-col justify-between">
            \${mediaHtml}
            <div class="p-3.5 space-y-2">
              <div class="flex items-center justify-between gap-2">
                <span class="font-mono text-[12.5px] font-semibold text-gray-900 truncate">+\${v.senderNumber}</span>
                <span class="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-violetBrand-50 text-violetBrand-700 uppercase">\${v.mediaType}</span>
              </div>
              \${v.caption ? \`<p class="text-[12px] text-gray-600 line-clamp-2">\${v.caption}</p>\` : ''}
              <div class="text-[11px] text-gray-400">\${new Date(v.savedAt || v.timestamp).toLocaleString()}</div>
              <a href="data:\${dataMime};base64,\${v.mediaBase64}" download="viewonce_\${v.senderNumber}_\${v.id}.\${dlExt}" class="block w-full text-center py-1.5 rounded-lg bg-violetBrand-50 hover:bg-violetBrand-100 text-violetBrand-700 text-[12px] font-semibold transition">
                Download \${v.mediaType.toUpperCase()}
              </a>
            </div>
          </div>
        \`;
      }).join('');

      // Also update Recent Saved View-Once preview strip on Dashboard Overview
      const strip = document.getElementById('overview-viewonce-strip');
      if (strip) {
        if (cachedViewOnce.length === 0) {
          strip.innerHTML = '<div class="col-span-full py-6 text-center text-[12.5px] text-gray-400">No View-Once media saved yet.</div>';
        } else {
          strip.innerHTML = cachedViewOnce.slice(0, 6).map((v, idx) => \`
            <div onclick="\${v.mediaType === 'image' ? 'openViewOnceLightbox(' + idx + ')' : "navigate('viewonce')"}" class="rounded-xl border border-hairline overflow-hidden bg-canvas cursor-pointer hover:border-violetBrand-400 transition">
              \${v.mediaType === 'image'
                ? \`<img src="data:image/jpeg;base64,\${v.mediaBase64}" class="w-full aspect-square object-cover" />\`
                : \`<div class="w-full aspect-square flex flex-col items-center justify-center text-violetBrand-600 text-[11px] font-semibold uppercase"><i data-lucide="\${v.mediaType === 'video' ? 'video' : 'mic'}" class="w-6 h-6 mb-1"></i>\${v.mediaType}</div>\`}
              <div class="p-2 text-[11px] font-mono text-gray-700 truncate">+\${v.senderNumber}</div>
            </div>
          \`).join('');
        }
      }
      lucide.createIcons();
    }

    function openViewOnceLightbox(idx) {
      const v = cachedViewOnce[idx];
      if (!v || v.mediaType !== 'image') return;
      const src = 'data:image/jpeg;base64,' + v.mediaBase64;
      document.getElementById('lightbox-img').src = src;
      document.getElementById('lightbox-title').textContent = 'View-Once from +' + v.senderNumber;
      document.getElementById('lightbox-date').textContent = new Date(v.savedAt || v.timestamp).toLocaleString();
      const dl = document.getElementById('lightbox-download');
      dl.href = src;
      dl.download = 'viewonce_' + v.senderNumber + '.jpg';
      document.getElementById('pfp-lightbox').classList.remove('hidden');
    }

    async function toggleAutomation(key) {
      const nextVal = !latestConfig[key];
      try {
        const res = await fetch('/api/config/automations', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ [key]: nextVal })
        });
        const data = await res.json();
        if (data.success) {
          latestConfig = { ...latestConfig, ...data.config };
          document.getElementById('toggle-' + key)?.classList.toggle('on', Boolean(latestConfig[key]));
          showToast('Automation updated');
        }
      } catch (_) {
        showToast('Failed to update automation');
      }
    }

    function renderActiveContactRules() {
      const list = document.getElementById('active-rules-list');
      const lbl = document.getElementById('rules-line-label');
      if (!list) return;
      if (lbl) lbl.textContent = currentNumber ? '+' + currentNumber : '';
      const rec = cachedNumbers.find(n => n.phoneNumber === currentNumber);
      const entries = Object.entries(rec?.contactSettings || {});
      if (entries.length === 0) {
        list.innerHTML = '<div class="p-4 rounded-xl bg-canvas border border-hairline text-center text-gray-500">No contact restrictions on this line yet.</div>';
        return;
      }
      list.innerHTML = entries.map(([jid, cfg]) => \`
        <div class="flex items-center justify-between p-3 rounded-xl bg-canvas border border-hairline">
          <div class="min-w-0">
            <div class="font-mono font-semibold text-gray-900 truncate">\${jid}</div>
            <div class="text-[12px] text-rose-600 mt-0.5">Disabled: \${(cfg.disabledCommands || []).map(c => '.' + c).join(', ')}</div>
          </div>
          <button onclick="clearContactRule('\${jid}')" class="text-[12px] font-medium text-gray-500 hover:text-rose-600 underline shrink-0 ml-2">Remove</button>
        </div>
      \`).join('');
    }

    async function saveContactRule() {
      const contactJid = document.getElementById('rule-contact-jid').value.trim();
      if (!contactJid) return showToast('Enter a contact phone number or group JID');
      if (!currentNumber) return showToast('Link a WhatsApp number first');
      const disabledCommands = Array.from(document.querySelectorAll('.rule-cmd-check:checked')).map(c => c.value);
      const res = await fetch('/api/numbers/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: currentNumber, contactJid, disabledCommands })
      });
      const data = await res.json();
      if (data.success) {
        showToast('Contact command rules saved!');
        await loadNumbers();
      } else {
        showToast(data.error || 'Failed to save rule');
      }
    }

    async function clearContactRule(jid) {
      await fetch('/api/numbers/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber: currentNumber, contactJid: jid, disabledCommands: [] })
      });
      showToast('Restriction removed');
      await loadNumbers();
    }

    async function loadDeletedMessages() {
      try {
        const res = await fetch('/api/deleted-messages?phoneNumber=' + encodeURIComponent(currentNumber || ''));
        const data = await res.json();
        cachedVault = data.messages || [];
        renderVaultMessages();
      } catch (_) {}
    }

    function renderVaultMessages() {
      const list = document.getElementById('vault-list');
      if (!list) return;
      const q = (document.getElementById('vault-search')?.value || '').toLowerCase();
      const filtered = cachedVault.filter(m =>
        (m.senderNumber || '').toLowerCase().includes(q) ||
        (m.text || '').toLowerCase().includes(q) ||
        (m.caption || '').toLowerCase().includes(q)
      );

      if (filtered.length === 0) {
        list.innerHTML = \`
          <div class="card p-10 text-center">
            <i data-lucide="archive" class="w-9 h-9 text-violetBrand-400 mx-auto mb-2.5"></i>
            <div class="text-[14.5px] font-semibold text-gray-900">Vault is monitoring +\${currentNumber || 'your active line'}</div>
            <p class="text-[12.5px] text-gray-500 max-w-md mx-auto mt-1">When anyone sends and deletes a message/media in a 1-on-1 DM — or sends a View-Once photo/video — it is automatically decrypted and saved here.</p>
          </div>
        \`;
        lucide.createIcons();
        return;
      }

      list.innerHTML = filtered.map(m => {
        let preview = '';
        let dlBtn = '';
        if (m.mediaBase64 && m.mediaType === 'image') {
          preview = \`<img src="data:image/jpeg;base64,\${m.mediaBase64}" class="w-20 h-20 object-cover rounded-xl border border-hairline shrink-0" />\`;
          dlBtn = \`<a href="data:image/jpeg;base64,\${m.mediaBase64}" download="vault_\${m.id}.jpg" class="pill px-3 py-1.5 text-[12px] font-semibold text-violetBrand-600 shrink-0">Download Image</a>\`;
        } else if (m.mediaBase64 && m.mediaType === 'video') {
          preview = \`<video src="data:video/mp4;base64,\${m.mediaBase64}" controls class="w-36 h-20 rounded-xl border border-hairline shrink-0"></video>\`;
          dlBtn = \`<a href="data:video/mp4;base64,\${m.mediaBase64}" download="vault_\${m.id}.mp4" class="pill px-3 py-1.5 text-[12px] font-semibold text-violetBrand-600 shrink-0">Download Video</a>\`;
        } else if (m.mediaBase64 && m.mediaType === 'audio') {
          preview = \`<audio src="data:audio/mp4;base64,\${m.mediaBase64}" controls class="w-52 shrink-0"></audio>\`;
        }
        return \`
          <div class="card p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div class="flex items-start gap-4 min-w-0">
              \${preview}
              <div class="min-w-0">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-mono text-[13px] font-semibold text-gray-900">+\${m.senderNumber}</span>
                  <span class="text-[10.5px] font-semibold px-2 py-0.5 rounded-full bg-violetBrand-50 text-violetBrand-700">\${m.mediaType ? m.mediaType.toUpperCase() : 'TEXT'}</span>
                  <span class="text-[11.5px] text-gray-400">\${new Date(m.deletedAt).toLocaleString()}</span>
                </div>
                <p class="text-[13px] text-gray-700 mt-1 break-words">\${m.text || m.caption || 'Recovered encrypted media'}</p>
                <div class="text-[11px] text-gray-400 font-mono mt-1">Line: +\${m.phoneNumber}</div>
              </div>
            </div>
            \${dlBtn}
          </div>
        \`;
      }).join('');
      lucide.createIcons();
    }

    async function loadSavedPfps() {
      try {
        const res = await fetch('/api/pfps?phoneNumber=' + encodeURIComponent(currentNumber || ''));
        const data = await res.json();
        cachedPfps = data.pfps || [];
        renderSavedPfps();
      } catch (_) {}
    }

    function renderSavedPfps() {
      const grid = document.getElementById('pfps-grid');
      if (!grid) return;
      const q = (document.getElementById('pfp-search')?.value || '').toLowerCase();
      const filtered = cachedPfps.filter(p => (p.targetNumber || '').toLowerCase().includes(q));

      if (filtered.length === 0) {
        grid.innerHTML = \`
          <div class="card p-10 text-center col-span-full">
            <i data-lucide="image" class="w-9 h-9 text-violetBrand-400 mx-auto mb-2.5"></i>
            <div class="text-[14.5px] font-semibold text-gray-900">No Profile Pictures Saved Yet</div>
            <p class="text-[12.5px] text-gray-500 max-w-md mx-auto mt-1">Reply to someone or type <code class="font-mono text-violetBrand-600">.savepfp 234...</code> in WhatsApp to save HD profile pictures straight to this gallery.</p>
          </div>
        \`;
        lucide.createIcons();
        return;
      }

      grid.innerHTML = filtered.map((p, idx) => \`
        <div class="card overflow-hidden flex flex-col group">
          <div onclick="openLightbox(\${idx})" class="aspect-square bg-gray-100 overflow-hidden cursor-pointer">
            <img src="data:image/jpeg;base64,\${p.imageBase64}" class="w-full h-full object-cover group-hover:scale-105 transition duration-200" alt="PFP" />
          </div>
          <div class="p-3 space-y-2">
            <div>
              <div class="font-mono text-[12.5px] font-semibold text-gray-900 truncate">+\${p.targetNumber}</div>
              <div class="text-[11px] text-gray-400">\${new Date(p.timestamp).toLocaleDateString()}</div>
            </div>
            <a href="data:image/jpeg;base64,\${p.imageBase64}" download="pfp_\${p.targetNumber}.jpg" class="block w-full text-center py-1.5 rounded-lg bg-violetBrand-50 hover:bg-violetBrand-100 text-violetBrand-700 text-[11.5px] font-semibold transition">
              Download HD
            </a>
          </div>
        </div>
      \`).join('');
      lucide.createIcons();
    }

    function openLightbox(idx) {
      const p = cachedPfps[idx];
      if (!p) return;
      const src = 'data:image/jpeg;base64,' + p.imageBase64;
      document.getElementById('lightbox-img').src = src;
      document.getElementById('lightbox-title').textContent = '+' + p.targetNumber;
      document.getElementById('lightbox-date').textContent = new Date(p.timestamp).toLocaleString();
      const dl = document.getElementById('lightbox-download');
      dl.href = src;
      dl.download = 'pfp_' + p.targetNumber + '.jpg';
      document.getElementById('pfp-lightbox').classList.remove('hidden');
    }

    function renderCommandsLibrary() {
      const grid = document.getElementById('commands-grid');
      if (!grid) return;
      const q = (document.getElementById('cmd-search')?.value || '').toLowerCase();
      const items = COMMANDS_CATALOG.filter(c =>
        c.cmd.toLowerCase().includes(q) || c.cat.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q)
      );
      grid.innerHTML = items.map(c => \`
        <div class="card p-4 flex flex-col justify-between gap-3">
          <div>
            <div class="flex items-center justify-between gap-2 mb-1.5">
              <code class="font-mono text-[13.5px] font-semibold text-violetBrand-700 bg-violetBrand-50 px-2 py-0.5 rounded-md">\${c.cmd}</code>
              <span class="text-[11px] font-medium text-gray-500">\${c.cat}</span>
            </div>
            <p class="text-[12.5px] text-gray-600">\${c.desc}</p>
          </div>
          <button onclick="navigator.clipboard.writeText('\${c.cmd.split(' ')[0]}');showToast('Copied \${c.cmd.split(' ')[0]}')" class="text-[12px] font-semibold text-gray-500 hover:text-violetBrand-600 self-start">
            Copy command
          </button>
        </div>
      \`).join('');
    }

    function openPairModal() { document.getElementById('pair-modal').classList.remove('hidden'); lucide.createIcons(); }
    function closePairModal() { document.getElementById('pair-modal').classList.add('hidden'); }

    async function submitNewNumber() {
      const phone = document.getElementById('new-number-phone').value.replace(/\\D/g, '');
      const label = document.getElementById('new-number-label').value.trim();
      if (!phone || phone.length < 8) return showToast('Enter a valid phone number with country code');
      const uid = currentUser?.uid || 'admin_default';
      const res = await fetch('/api/numbers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: uid, phoneNumber: phone, label: label || ('Line ...' + phone.slice(-2)) })
      });
      const data = await res.json();
      if (data.success) {
        currentNumber = phone;
        localStorage.setItem('omni_active_number', currentNumber);
        document.getElementById('phone-input').value = phone;
        closePairModal();
        navigate('numbers');
        await loadNumbers();
        showToast('Number added! Click Get Code to pair it.');
      } else {
        showToast(data.error || 'Could not add number');
      }
    }

    async function requestPairingCode() {
      const phone = document.getElementById('phone-input').value.replace(/\\D/g, '');
      if (!phone || phone.length < 8) return showToast('Enter a valid phone number with country code');
      const btn = document.getElementById('btn-pair');
      btn.disabled = true;
      btn.textContent = 'Requesting...';
      try {
        const res = await fetch('/api/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phoneNumber: phone })
        });
        const data = await res.json();
        if (data.pairingCode) {
          document.getElementById('display-pairing-code').textContent = data.pairingCode;
          document.getElementById('pairing-code-box').classList.remove('hidden');
          showToast('8-Digit Pairing Code ready!');
        } else {
          showToast(data.error || 'Failed to get pairing code');
        }
      } catch (e) {
        showToast('Network error: ' + e.message);
      } finally {
        btn.disabled = false;
        btn.textContent = 'Get Code';
      }
    }

    function copyPairingCode() {
      const code = document.getElementById('display-pairing-code').textContent.trim();
      navigator.clipboard.writeText(code);
      showToast('Copied pairing code: ' + code);
    }

    function copySessionData() {
      if (window.sessionData) {
        navigator.clipboard.writeText(window.sessionData);
        showToast('WA_SESSION_DATA copied to clipboard!');
      } else {
        showToast('Session is still initializing — try again in 3 seconds.');
      }
    }

    function openAuthModal() {
      document.getElementById('auth-error').classList.add('hidden');
      document.getElementById('auth-modal').classList.remove('hidden');
      lucide.createIcons();
    }
    function closeAuthModal() { document.getElementById('auth-modal').classList.add('hidden'); }

    function toggleAuthMode() {
      isRegisterMode = !isRegisterMode;
      document.getElementById('auth-title').textContent = isRegisterMode ? 'Create Gmail Account' : 'Sign In with Gmail';
      document.getElementById('btn-auth-submit').textContent = isRegisterMode ? 'Create Account' : 'Sign In';
      document.getElementById('auth-name-wrap').classList.toggle('hidden', !isRegisterMode);
      document.getElementById('auth-toggle-label').textContent = isRegisterMode ? 'Already have an account?' : "Don't have an account?";
      document.getElementById('auth-toggle-btn').textContent = isRegisterMode ? 'Sign In' : 'Create account';
      document.getElementById('auth-error').classList.add('hidden');
    }

    async function submitAuth() {
      const email = document.getElementById('auth-email').value.trim();
      const password = document.getElementById('auth-password').value;
      const displayName = document.getElementById('auth-name').value.trim();
      const errBox = document.getElementById('auth-error');
      errBox.classList.add('hidden');

      const endpoint = isRegisterMode ? '/api/auth/register' : '/api/auth/login';
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email, password, displayName })
        });
        const data = await res.json();
        if (res.ok && data.user) {
          currentUser = data.user;
          localStorage.setItem('omni_user', JSON.stringify(currentUser));
          updateUserUI();
          closeAuthModal();
          await loadNumbers();
          showToast('Signed in as ' + currentUser.email);
        } else {
          errBox.textContent = data.error || 'Authentication failed';
          errBox.classList.remove('hidden');
        }
      } catch (e) {
        errBox.textContent = 'Network error: ' + e.message;
        errBox.classList.remove('hidden');
      }
    }

    function signOutUser() {
      currentUser = null;
      localStorage.removeItem('omni_user');
      updateUserUI();
      loadNumbers();
      showToast('Signed out');
    }

    function updateUserUI() {
      const name = currentUser?.displayName || 'Administrator';
      const email = currentUser?.email || 'admin@omnibot.io';
      const initials = name.slice(0, 2).toUpperCase();
      document.getElementById('header-user-name').textContent = name;
      document.getElementById('header-user-initials').textContent = initials;
      document.getElementById('sidebar-workspace-sub').textContent = email;
      document.getElementById('settings-avatar').textContent = initials;
      document.getElementById('settings-name').textContent = name;
      document.getElementById('settings-email').textContent = email;
    }

    window.addEventListener('DOMContentLoaded', () => {
      lucide.createIcons();
      updateUserUI();
      initCharts();
      renderCommandsLibrary();
      const startPage = (window.location.hash || '#analytics').replace('#', '');
      navigate(startPage, false);
      pollAll();
      setInterval(pollAll, 5000);
    });
  </script>
</body>
</html>`);
}
