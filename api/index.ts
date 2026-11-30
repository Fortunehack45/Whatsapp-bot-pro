import type { IncomingMessage, ServerResponse } from "node:http";
import { config, SystemInfo } from "@bot/core";
import { createTelegramBot } from "../apps/telegram/dist/bot.js";
import { webhookCallback } from "grammy";
import { WhatsAppClient } from "../apps/whatsapp/dist/client.js";

let tgWebhookHandler: any = null;

if (config.telegramToken) {
  try {
    const bot = createTelegramBot();
    if (bot) {
      tgWebhookHandler = webhookCallback(bot, "http");
    }
  } catch (err) {
    console.error("[Vercel Webhook] Bot init error:", err);
  }
}

function parseJsonBody(req: IncomingMessage): Promise<any> {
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
  });
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse
) {
  // Set CORS headers for all responses
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const url = (req.url || "/").split("?")[0];
  const wa = WhatsAppClient.getInstance();

  // 1. Health check endpoint
  if (url === "/api/health" || url === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: "healthy",
        uptimeSeconds: Math.floor(process.uptime()),
        timestamp: new Date().toISOString(),
        botName: config.botName,
        whatsappStatus: wa.connectionStatus,
        aiProvider: config.aiProvider,
        antiDeleteDm: config.waAntiDeleteDm,
      })
    );
  }

  // 2. WhatsApp Status API
  if (url === "/api/status" && req.method === "GET") {
    const stats = SystemInfo.getStats();
    res.writeHead(200, { "Content-Type": "application/json" });
    return res.end(
      JSON.stringify({
        status: wa.connectionStatus,
        user: wa.activeUser,
        qrDataUrl: wa.latestQrDataUrl,
        latestPairingCode: wa.latestPairingCode,
        sessionBase64: wa.latestSessionBase64,
        stats,
        config: {
          botName: config.botName,
          botPrefix: config.botPrefix,
          aiProvider: config.aiProvider,
          aiModel: config.aiModel,
          antiDeleteDm: config.waAntiDeleteDm,
          autoViewStatus: config.waAutoViewStatus,
        },
      })
    );
  }

  // 3. WhatsApp Pairing Code API
  if (url === "/api/pair" && req.method === "POST") {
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

  // 4. Telegram Webhook handler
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

  // 5. Interactive Frontend Dashboard
  res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  return res.end(`
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${config.botName} — Dashboard & WhatsApp Connect</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=JetBrains+Mono:wght@400;600&display=swap" rel="stylesheet">
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif;
      background: #090d16;
      color: #f1f5f9;
      min-height: 100vh;
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 32px 16px;
    }
    .container { max-width: 860px; width: 100%; }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 28px;
      padding-bottom: 20px;
      border-bottom: 1px solid #1e293b;
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-icon {
      width: 44px; height: 44px; border-radius: 12px;
      background: linear-gradient(135deg, #10b981 0%, #059669 100%);
      display: flex; align-items: center; justify-content: center;
      font-size: 22px; box-shadow: 0 4px 12px rgba(16, 185, 129, 0.3);
    }
    .brand-title { font-size: 22px; font-weight: 700; color: #ffffff; letter-spacing: -0.5px; }
    .brand-subtitle { font-size: 13px; color: #94a3b8; }
    .status-pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 14px; border-radius: 9999px; font-size: 13px; font-weight: 600;
      background: #1e293b; border: 1px solid #334155; transition: all 0.3s;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: #94a3b8; }
    .dot.connected { background: #10b981; box-shadow: 0 0 10px #10b981; }
    .dot.connecting { background: #f59e0b; box-shadow: 0 0 10px #f59e0b; }
    .dot.disconnected { background: #ef4444; }

    .grid { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; margin-bottom: 24px; }
    @media(max-width: 720px) { .grid { grid-template-columns: 1fr; } }

    .card {
      background: #111827; border: 1px solid #1f2937; border-radius: 16px;
      padding: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.3);
    }
    .card-title {
      font-size: 17px; font-weight: 600; margin-bottom: 16px;
      display: flex; align-items: center; gap: 8px;
    }

    .tabs { display: flex; gap: 8px; margin-bottom: 16px; background: #0b0f19; padding: 4px; border-radius: 10px; }
    .tab-btn {
      flex: 1; padding: 8px 12px; font-size: 13px; font-weight: 600; border: none;
      background: transparent; color: #94a3b8; border-radius: 8px; cursor: pointer;
      transition: all 0.2s;
    }
    .tab-btn.active { background: #1f2937; color: #ffffff; }

    .input-group { margin-bottom: 14px; }
    label { display: block; font-size: 12px; font-weight: 600; color: #94a3b8; margin-bottom: 6px; text-transform: uppercase; letter-spacing: 0.5px; }
    input[type="text"] {
      width: 100%; padding: 12px 14px; background: #0b0f19; border: 1px solid #374151;
      border-radius: 10px; color: #f8fafc; font-size: 15px; outline: none; transition: border 0.2s;
    }
    input[type="text"]:focus { border-color: #10b981; }
    .btn {
      width: 100%; padding: 12px; border-radius: 10px; border: none; font-size: 14px; font-weight: 600;
      cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px;
      background: linear-gradient(135deg, #10b981 0%, #059669 100%); color: white;
      transition: transform 0.1s, opacity 0.2s; box-shadow: 0 4px 12px rgba(16, 185, 129, 0.2);
    }
    .btn:hover { opacity: 0.95; }
    .btn:active { transform: scale(0.98); }

    .code-box {
      margin-top: 16px; background: #0b0f19; border: 1px dashed #10b981;
      border-radius: 12px; padding: 16px; text-align: center;
    }
    .pairing-code {
      font-family: 'JetBrains Mono', monospace; font-size: 26px; font-weight: 700;
      color: #34d399; letter-spacing: 4px; margin: 8px 0;
    }
    .copy-btn {
      background: #1f2937; border: 1px solid #374151; color: #cbd5e1;
      padding: 6px 14px; border-radius: 6px; font-size: 12px; cursor: pointer;
    }
    .copy-btn:hover { background: #374151; color: #ffffff; }

    #qr-container {
      display: flex; flex-direction: column; align-items: center; justify-content: center;
      padding: 16px; min-height: 220px;
    }
    #qr-img {
      border-radius: 12px; background: white; padding: 8px;
      box-shadow: 0 4px 15px rgba(0,0,0,0.5); width: 200px; height: 200px;
    }

    .stat-row { display: flex; justify-content: space-between; padding: 10px 0; border-bottom: 1px solid #1f2937; font-size: 14px; }
    .stat-row:last-child { border-bottom: none; }
    .stat-label { color: #94a3b8; }
    .stat-val { font-weight: 600; font-family: 'JetBrains Mono', monospace; }

    .features-list { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 14px; }
    .feature-tag {
      background: #1f2937; padding: 4px 10px; border-radius: 6px; font-size: 12px;
      color: #cbd5e1; border: 1px solid #374151;
    }

    .connected-banner {
      background: rgba(16, 185, 129, 0.1); border: 1px solid #10b981;
      border-radius: 12px; padding: 18px; text-align: center; margin-top: 12px;
    }

    footer { text-align: center; color: #64748b; font-size: 13px; margin-top: auto; padding-top: 24px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div class="brand">
        <div class="brand-icon">🤖</div>
        <div>
          <div class="brand-title">${config.botName}</div>
          <div class="brand-subtitle">Unified Media & WhatsApp Web Engine</div>
        </div>
      </div>
      <div class="status-pill" id="status-pill">
        <span class="dot" id="status-dot"></span>
        <span id="status-text">Checking status...</span>
      </div>
    </header>

    <div class="grid">
      <!-- WhatsApp Linker Card -->
      <div class="card">
        <div class="card-title">📱 Connect WhatsApp</div>

        <div id="connection-connected-banner" class="connected-banner" style="display: none;">
          <div style="font-size: 20px; margin-bottom: 6px;">🎉</div>
          <div style="font-weight: 700; color: #34d399; font-size: 16px;">WhatsApp is Connected!</div>
          <div style="font-size: 13px; color: #94a3b8; margin-top: 4px;" id="connected-user-number">Ready to receive commands</div>
          <div style="font-size: 12px; color: #64748b; margin-top: 8px;">Type <code style="color: #38bdf8;">${config.botPrefix}help</code> or <code style="color: #38bdf8;">${config.botPrefix}ping</code> in WhatsApp!</div>
          
          <div id="session-export-box" style="margin-top: 14px; padding: 12px; background: #0b0f19; border-radius: 10px; border: 1px solid #1e293b; text-align: left;">
            <div style="font-size: 12px; color: #cbd5e1; font-weight: 600; margin-bottom: 4px;">⚡ Vercel Persistent Session Token</div>
            <div style="font-size: 11px; color: #94a3b8; margin-bottom: 8px;">Keep your WhatsApp bot permanently connected on Vercel across cold starts:</div>
            <button class="copy-btn" id="btn-copy-session" onclick="copySessionData()" style="width: 100%; padding: 8px; font-weight: 600; background: #1f2937; border-color: #38bdf8; color: #38bdf8;">📋 Copy WA_SESSION_DATA for Vercel</button>
            <div style="font-size: 10px; color: #64748b; margin-top: 6px;">Add to Vercel Settings &gt; Environment Variables as <code style="color: #34d399;">WA_SESSION_DATA</code>.</div>
          </div>
        </div>

        <div id="connection-controls">
          <div class="tabs">
            <button class="tab-btn active" id="tab-pairing-btn" onclick="switchTab('pairing')">8-Digit Pairing Code</button>
            <button class="tab-btn" id="tab-qr-btn" onclick="switchTab('qr')">QR Code</button>
          </div>

          <!-- Pairing Code Tab -->
          <div id="tab-pairing">
            <div class="input-group">
              <label for="phone">Your WhatsApp Phone Number (with Country Code)</label>
              <input type="text" id="phone" placeholder="e.g. 2348012345678" value="${config.waPhoneNumber}">
              <div style="font-size: 11px; color: #64748b; margin-top: 4px;">Enter numbers only, without plus (+) sign.</div>
            </div>
            <button class="btn" id="btn-pair" onclick="requestPairingCode()">
              <span>Generate 8-Digit Pairing Code</span>
            </button>
            <div class="code-box" id="code-box" style="display: none;">
              <div style="font-size: 12px; color: #94a3b8;">Enter this code in WhatsApp:</div>
              <div class="pairing-code" id="display-code">---- ----</div>
              <button class="copy-btn" onclick="copyCode()">📋 Copy Code</button>
              <div style="font-size: 12px; color: #94a3b8; margin-top: 10px; line-height: 1.4;">
                1. Open WhatsApp on your phone<br>
                2. Tap <strong>Settings</strong> > <strong>Linked Devices</strong><br>
                3. Tap <strong>Link a Device</strong><br>
                4. Tap <strong>Link with phone number instead</strong> at the bottom<br>
                5. Enter the code above!
              </div>
            </div>
          </div>

          <!-- QR Code Tab -->
          <div id="tab-qr" style="display: none;">
            <div id="qr-container">
              <div id="qr-loading" style="padding: 30px; color: #94a3b8; font-size: 13px;">
                ⏳ Generating live WhatsApp QR Code...
              </div>
              <img id="qr-img" style="display: none;" alt="WhatsApp QR Code">
              <div id="qr-msg" style="margin-top: 14px; font-size: 12px; color: #94a3b8; text-align: center; line-height: 1.4;">
                Open WhatsApp > <strong>Linked Devices</strong> > <strong>Link a Device</strong><br>Point your camera at this QR Code
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- Bot Diagnostics Card -->
      <div class="card">
        <div class="card-title">⚡ Live Diagnostics</div>
        <div class="stat-row">
          <span class="stat-label">Bot Engine</span>
          <span class="stat-val" style="color: #38bdf8;">${config.botName} v1.0</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">System Uptime</span>
          <span class="stat-val" id="stat-uptime">Loading...</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">RAM Usage</span>
          <span class="stat-val" id="stat-ram">Loading...</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">AI Engine</span>
          <span class="stat-val" style="color: #a855f7;">${config.aiProvider.toUpperCase()} (${config.aiModel})</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">DM Anti-Delete</span>
          <span class="stat-val" style="color: #10b981;">${config.waAntiDeleteDm ? "Active (1-on-1)" : "Disabled"}</span>
        </div>
        <div class="stat-row">
          <span class="stat-label">Status Auto-View</span>
          <span class="stat-val" style="color: #10b981;">${config.waAutoViewStatus ? "Active" : "Disabled"}</span>
        </div>

        <div style="margin-top: 16px;">
          <label>Active Core Modules</label>
          <div class="features-list">
            <span class="feature-tag">🎵 Vibra Music 320kbps</span>
            <span class="feature-tag">🎬 Video Downloader (yt-dlp)</span>
            <span class="feature-tag">🍿 Movie Magnets</span>
            <span class="feature-tag">📱 APK Downloader</span>
            <span class="feature-tag">❤️ View-Once Saver</span>
            <span class="feature-tag">🚫 DM Anti-Delete</span>
            <span class="feature-tag">🗞️ News Aggregator</span>
          </div>
        </div>
      </div>
    </div>

    <footer>
      ${config.botName} &copy; 2026 — 24/7 Monorepo Service for Telegram & WhatsApp
    </footer>
  </div>

  <script>
    let currentTab = 'pairing';
    function switchTab(tab) {
      currentTab = tab;
      document.getElementById('tab-pairing').style.display = tab === 'pairing' ? 'block' : 'none';
      document.getElementById('tab-qr').style.display = tab === 'qr' ? 'block' : 'none';
      document.getElementById('tab-pairing-btn').classList.toggle('active', tab === 'pairing');
      document.getElementById('tab-qr-btn').classList.toggle('active', tab === 'qr');
      pollStatus();
    }

    async function pollStatus() {
      try {
        const res = await fetch('/api/status');
        const data = await res.json();

        const dot = document.getElementById('status-dot');
        const text = document.getElementById('status-text');
        const connectedBanner = document.getElementById('connection-connected-banner');
        const connectionControls = document.getElementById('connection-controls');

        dot.className = 'dot ' + data.status;
        if (data.status === 'connected') {
          const userNum = data.user?.id ? data.user.id.split(':')[0] : '';
          text.textContent = 'Connected ' + (userNum ? '(+' + userNum + ')' : '');
          connectedBanner.style.display = 'block';
          connectionControls.style.display = 'none';
          document.getElementById('connected-user-number').textContent = 'Linked to +' + userNum;
        } else {
          connectedBanner.style.display = 'none';
          connectionControls.style.display = 'block';
          if (data.status === 'connecting') {
            text.textContent = 'Connecting...';
          } else {
            text.textContent = 'Ready to Link';
          }
        }

        if (data.sessionBase64) {
          window.sessionData = data.sessionBase64;
        }

        if (data.stats) {
          document.getElementById('stat-uptime').textContent = data.stats.uptimeFormatted;
          document.getElementById('stat-ram').textContent = data.stats.memoryUsageMb.formatted;
        }

        if (data.latestPairingCode && !document.getElementById('code-box').style.display.includes('block')) {
          document.getElementById('display-code').textContent = data.latestPairingCode;
          document.getElementById('code-box').style.display = 'block';
        }

        const qrImg = document.getElementById('qr-img');
        const qrLoading = document.getElementById('qr-loading');

        if (data.qrDataUrl) {
          qrImg.src = data.qrDataUrl;
          qrImg.style.display = 'block';
          qrLoading.style.display = 'none';
        } else if (data.status !== 'connected') {
          qrLoading.textContent = '⏳ Preparing WhatsApp session...';
        }
      } catch (err) {}
    }

    async function requestPairingCode() {
      const phoneInput = document.getElementById('phone');
      const phone = phoneInput.value.replace(/\\D/g, '');

      if (!phone || phone.length < 8) {
        return alert('Please enter your full WhatsApp phone number with country code without plus sign (e.g. 2348012345678).');
      }

      const btn = document.getElementById('btn-pair');
      btn.innerHTML = '<span>⏳ Requesting Code from WhatsApp...</span>';
      btn.disabled = true;

      try {
        const res = await fetch('/api/pair', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phoneNumber: phone })
        });
        const data = await res.json();
        if (data.pairingCode) {
          document.getElementById('display-code').textContent = data.pairingCode;
          document.getElementById('code-box').style.display = 'block';
          document.getElementById('code-box').scrollIntoView({ behavior: 'smooth' });
        } else {
          alert(data.error || 'Failed to generate code.');
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      } finally {
        btn.innerHTML = '<span>Generate 8-Digit Pairing Code</span>';
        btn.disabled = false;
      }
    }

    function copyCode() {
      const code = document.getElementById('display-code').textContent.trim();
      navigator.clipboard.writeText(code);
      alert('Pairing code copied to clipboard: ' + code);
    }

    function copySessionData() {
      if (window.sessionData) {
        navigator.clipboard.writeText(window.sessionData);
        alert('✅ Session data copied to clipboard!\n\nPaste this into your Vercel Project Settings > Environment Variables as "WA_SESSION_DATA" so your session stays active across deploys!');
      } else {
        alert('Session data is loading, please try again in a moment.');
      }
    }

    setInterval(pollStatus, 2500);
    pollStatus();
  </script>
</body>
</html>
  `);
}
