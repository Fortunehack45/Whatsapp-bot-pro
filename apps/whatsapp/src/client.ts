import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  WASocket,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  proto,
  WAMessage,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import QRCode from "qrcode";
import path from "node:path";
import fs from "node:fs";
import { config, DmMessageStore, AntiSpamEngine, FirebaseBotService } from "@bot/core";
import os from "node:os";
import { MessageHandler } from "./handlers/messageHandler.js";
import { ReactionHandler } from "./handlers/reactionHandler.js";
import { StatusHandler } from "./handlers/statusHandler.js";
import { AntiDeleteHandler } from "./handlers/antiDeleteHandler.js";
import { ViewOnceHandler } from "./handlers/viewOnceHandler.js";

const isServerless = process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME;

// In-memory message store for Baileys Signal E2EE retry requests
// WhatsApp mobile clients send retry requests to companion web clients.
// Having getMessage and msgRetryCounterCache prevents "Waiting for this message. This may take a while."
const rawMessageCache = new Map<string, proto.IMessage>();
const retryCounterCache = new Map<string, number>();
const botSentMessageIds = new Set<string>();
const lidToPnMap = new Map<string, string>();

export function recordLidPnMapping(lid?: string | null, pn?: string | null) {
  if (!lid || !pn) return;
  const cleanLid = lid.split(":")[0];
  const cleanPn = pn.split(":")[0];
  if (cleanLid.endsWith("@lid") && cleanPn.endsWith("@s.whatsapp.net")) {
    lidToPnMap.set(cleanLid, cleanPn);
  }
}

export function resolvePreferredJid(jid: string, key?: any, ownerPhoneJid?: string, ownerLid?: string): string {
  if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") return jid;
  const clean = jid.split(":")[0];

  // If this is the owner's own LID ("Message yourself"), always map to owner's @s.whatsapp.net
  if (ownerLid && clean === ownerLid.split(":")[0] && ownerPhoneJid) {
    return ownerPhoneJid;
  }

  // If key carried senderPn for this @lid chat, record and use it so Signal stays on @s.whatsapp.net
  if (clean.endsWith("@lid")) {
    const senderPn = key?.senderPn || key?.participantPn;
    if (senderPn && typeof senderPn === "string" && senderPn.includes("@s.whatsapp.net")) {
      const normalizedPn = senderPn.split(":")[0].includes("@")
        ? senderPn.split(":")[0]
        : `${senderPn.split(":")[0]}@s.whatsapp.net`;
      if (!key?.fromMe) {
        recordLidPnMapping(clean, normalizedPn);
        return normalizedPn;
      }
    }
    const mapped = lidToPnMap.get(clean);
    if (mapped) return mapped;
  }

  return jid;
}

export function trackBotSentMessage(id?: string | null) {
  if (!id) return;
  botSentMessageIds.add(id);
  if (botSentMessageIds.size > 1000) {
    const oldest = botSentMessageIds.values().next().value;
    if (oldest) botSentMessageIds.delete(oldest);
  }
}

export function isBotSentMessage(id?: string | null): boolean {
  if (!id) return false;
  return botSentMessageIds.has(id) || id.startsWith("BAE5");
}

export const msgRetryCounterCache = {
  get<T>(key: string): T | undefined {
    return retryCounterCache.get(key) as unknown as T | undefined;
  },
  set<T>(key: string, value: T): void {
    retryCounterCache.set(key, Number(value));
  },
  del(key: string): void {
    retryCounterCache.delete(key);
  },
  flushAll(): void {
    retryCounterCache.clear();
  },
};

export function cacheMessageForRetry(id: string, message: proto.IMessage) {
  if (!id || !message) return;
  rawMessageCache.set(id, message);
  if (rawMessageCache.size > 3000) {
    const oldestKey = rawMessageCache.keys().next().value;
    if (oldestKey) rawMessageCache.delete(oldestKey);
  }
}

export function getCachedRawMessage(id: string): proto.IMessage | undefined {
  return rawMessageCache.get(id);
}

function parseTimestampSeconds(rawTs: any): number {
  if (typeof rawTs === "number" && Number.isFinite(rawTs)) {
    return rawTs > 1e12 ? Math.floor(rawTs / 1000) : rawTs;
  }
  if (typeof rawTs === "bigint") {
    const n = Number(rawTs);
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  if (typeof rawTs === "string" && /^\d+$/.test(rawTs.trim())) {
    const n = Number(rawTs.trim());
    return n > 1e12 ? Math.floor(n / 1000) : n;
  }
  if (rawTs && typeof rawTs === "object") {
    if (typeof rawTs.toNumber === "function") {
      const n = rawTs.toNumber();
      return n > 1e12 ? Math.floor(n / 1000) : n;
    }
    if (typeof rawTs.low === "number") {
      const n = rawTs.low >>> 0;
      return n > 1e12 ? Math.floor(n / 1000) : n;
    }
  }
  return 0;
}

export class WhatsAppClient {
  private static instance: WhatsAppClient | null = null;
  public sock: WASocket | null = null;
  private authDir = isServerless
    ? path.join(os.tmpdir(), "omni_bot_auth", "baileys_auth")
    : path.resolve(process.cwd(), "auth/baileys_auth");

  public connectionStatus: "disconnected" | "connecting" | "connected" =
    "disconnected";
  public latestQr: string | null = null;
  public latestQrDataUrl: string | null = null;
  public activeUser: { id?: string; lid?: string; name?: string } | null = null;
  public latestPairingCode: string | null = null;
  public latestSessionBase64: string | null = null;

  public static getInstance(): WhatsAppClient {
    if (!this.instance) {
      this.instance = new WhatsAppClient();
    }
    return this.instance;
  }

  /**
   * Request an 8-digit pairing code for the given phone number
   */
  public async requestPairingCode(phoneNumber: string): Promise<string> {
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    if (!cleanNumber || cleanNumber.length < 8) {
      throw new Error(
        "Invalid phone number. Please include your country code without '+' (e.g. 2348012345678)."
      );
    }

    // If socket is disconnected or not initialized, start it and wait
    if (!this.sock || this.connectionStatus === "disconnected") {
      console.log(`[WhatsApp] Socket not connected. Initializing for +${cleanNumber}...`);
      await this.start();
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }

    if (!this.sock) {
      throw new Error("Unable to establish WhatsApp socket connection. Please try again.");
    }

    try {
      const rawCode = await this.sock.requestPairingCode(cleanNumber);
      const formatted = rawCode?.match(/.{1,4}/g)?.join("-") || rawCode;
      this.latestPairingCode = formatted;

      console.log("\n=======================================================");
      console.log(`📱 WhatsApp Pairing Code for +${cleanNumber}: ${formatted}`);
      console.log("Enter this code in WhatsApp > Linked Devices > Link with phone number");
      console.log("=======================================================\n");

      return formatted;
    } catch (err: any) {
      console.error(`[WhatsApp] Pairing Code Error for +${cleanNumber}:`, err.message);
      // If connection closed during request, restart socket for fresh attempt
      if (err.message?.includes("Connection Closed")) {
        await this.start();
        throw new Error(
          "Connection refreshed. Please click 'Generate 8-Digit Pairing Code' again."
        );
      }
      throw err;
    }
  }

  public async start() {
    try {
      WhatsAppClient.instance = this;

      // Clean up previous socket and listeners to avoid multi-socket connection leaks
      if (this.sock) {
        try {
          this.sock.ev.removeAllListeners("connection.update");
          this.sock.ev.removeAllListeners("creds.update");
          this.sock.ev.removeAllListeners("messages.upsert");
          this.sock.ev.removeAllListeners("messages.reaction");
          this.sock.ev.removeAllListeners("messages.update");
          this.sock.ev.removeAllListeners("messaging-history.set");
          this.sock.ws?.close();
        } catch (_) {}
        this.sock = null;
      }

      if (!fs.existsSync(this.authDir)) {
        fs.mkdirSync(this.authDir, { recursive: true });
      }

      // Restore credentials from environment variable if present (useful for Vercel/Cloud deployments)
      const sessionEnv = process.env.WA_SESSION_DATA || process.env.SESSION_ID;
      const credsPath = path.join(this.authDir, "creds.json");
      if (sessionEnv && !fs.existsSync(credsPath)) {
        try {
          const jsonStr = Buffer.from(sessionEnv.trim(), "base64").toString("utf8");
          fs.writeFileSync(credsPath, jsonStr);
          console.log("✅ [WhatsApp] Successfully restored credentials from WA_SESSION_DATA environment variable!");
        } catch (e: any) {
          console.warn("[WhatsApp] Could not restore from WA_SESSION_DATA:", e.message);
        }
      }

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      // Cache existing session base64 if creds exist
      if (fs.existsSync(credsPath)) {
        try {
          this.latestSessionBase64 = Buffer.from(fs.readFileSync(credsPath, "utf8")).toString("base64");
        } catch (_) {}
      }

      let version: [number, number, number] | undefined;
      try {
        const waWeb = await fetchLatestWaWebVersion({});
        if (waWeb?.version) {
          version = waWeb.version;
        }
      } catch (_) {}
      if (!version) {
        try {
          const fetched = await fetchLatestBaileysVersion();
          version = fetched.version;
        } catch (_) {
          // Fallback default version if offline check fails
        }
      }

      const logger = pino({ level: "silent" });
      this.connectionStatus = "connecting";

      this.sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          // Crucial: Cacheable Signal key store prevents concurrent ratchet corruption ("Bad MAC" / "Waiting for this message")
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        browser: Browsers.ubuntu("Chrome"),
        syncFullHistory: false,
        markOnlineOnConnect: false,
        emitOwnEvents: true,
        generateHighQualityLinkPreview: true,
        connectTimeoutMs: 60000,
        defaultQueryTimeoutMs: 60000,
        keepAliveIntervalMs: 30000,
        maxMsgRetryCount: 5,
        retryRequestDelayMs: 250,
        msgRetryCounterCache,
        // Crucial: getMessage satisfies WhatsApp retry receipts, eliminating "Waiting for this message"
        getMessage: async (key) => {
          if (key.id && rawMessageCache.has(key.id)) {
            return rawMessageCache.get(key.id);
          }
          const dm = key.id ? DmMessageStore.get(key.id) : undefined;
          if (dm?.rawMessage?.message) {
            return dm.rawMessage.message;
          }
          return undefined;
        },
      });

      // Automatically track & cache every outgoing message for echo-loop prevention and Signal retry receipts
      const rawSendMessage = this.sock.sendMessage.bind(this.sock);
      this.sock.sendMessage = (async (...args: Parameters<WASocket["sendMessage"]>) => {
        const sent = await rawSendMessage(...args);
        if (sent?.key?.id) {
          trackBotSentMessage(sent.key.id);
          if (sent.message) {
            cacheMessageForRetry(sent.key.id, sent.message);
          }
        }
        return sent;
      }) as WASocket["sendMessage"];

      // Handle credentials update
      this.sock.ev.on("creds.update", saveCreds);

      // Learn LID <-> Phone JID mappings from contacts so 1-on-1 replies stay on consistent @s.whatsapp.net Signal sessions
      this.sock.ev.on("contacts.upsert", (contacts) => {
        for (const c of contacts) {
          if (c.lid && c.id) recordLidPnMapping(c.lid, c.id);
        }
      });
      this.sock.ev.on("contacts.update", (contacts) => {
        for (const c of contacts) {
          if ((c as any).lid && c.id) recordLidPnMapping((c as any).lid, c.id);
        }
      });

      // Handle connection updates (Pairing code & QR)
      this.sock.ev.on("connection.update", async (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
          this.latestQr = qr;
          try {
            this.latestQrDataUrl = await QRCode.toDataURL(qr, {
              margin: 2,
              scale: 6,
            });
          } catch (_) {}

          if (config.waAuthMethod === "qr") {
            console.log("\n================ WHATSAPP QR CODE ================");
            console.log("Scan this QR code with WhatsApp > Linked Devices:");
            qrcode.generate(qr, { small: true });
            console.log("===================================================\n");
          }
        }

        // If pairing phone number was set in .env and not registered yet
        if (!this.sock?.authState.creds.registered && config.waPhoneNumber && !this.latestPairingCode) {
          setTimeout(async () => {
            try {
              await this.requestPairingCode(config.waPhoneNumber);
            } catch (_) {}
          }, 3000);
        }

        if (connection === "close") {
          this.connectionStatus = "disconnected";
          this.activeUser = null;
          const statusCode = (lastDisconnect?.error as Boom)?.output?.statusCode;
          const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

          console.log(
            `[WhatsApp] Connection closed (code: ${statusCode}). Reconnecting: ${shouldReconnect}`
          );

          if (shouldReconnect) {
            setTimeout(() => {
              this.start().catch((err) => {
                console.warn("[WhatsApp] Reconnect retry error:", err?.message || err);
              });
            }, 3000);
          } else {
            console.log("[WhatsApp] Logged out. Resetting session credentials.");
            try {
              fs.rmSync(this.authDir, { recursive: true, force: true });
            } catch (_) {}
            setTimeout(() => {
              this.start().catch((err) => {
                console.warn("[WhatsApp] Reconnect after logout retry error:", err?.message || err);
              });
            }, 3000);
          }
        } else if (connection === "open") {
          this.connectionStatus = "connected";
          this.latestQr = null;
          this.latestQrDataUrl = null;
          this.latestPairingCode = null;
          this.activeUser = this.sock?.user || null;
          // Anchor boot cutoff so any queued offline messages from before reconnect never re-run
          AntiSpamEngine.setBootTime(Date.now());

          const userNumber = this.sock?.user?.id ? this.sock.user.id.split(":")[0] : "Bot";
          console.log(
            `\n✅ [WhatsApp] Connected successfully as ${this.sock?.user?.name || "Bot"} (+${userNumber})`
          );
          console.log(`🤖 Bot Name: ${config.botName} | Prefix: ${config.botPrefix}\n`);

          // Register connected number in Firebase DB
          try {
            if (userNumber && userNumber !== "Bot") {
              await FirebaseBotService.linkWhatsAppNumber("admin_default", userNumber, {
                pushName: this.sock?.user?.name || "Primary Line",
                label: `Primary (+${userNumber})`,
                status: "connected",
                sessionBase64: this.latestSessionBase64 || undefined,
              });
            }
          } catch (_) {}
        }
      });

      // Process chat history sync to capture recent view-once and DM messages
      this.sock.ev.on("messaging-history.set", async ({ messages }) => {
        console.log(`[WhatsApp] Processing history sync (${messages.length} messages)...`);
        for (const msg of messages) {
          if (!msg.message || !msg.key.id) continue;
          cacheMessageForRetry(msg.key.id, msg.message);
          ViewOnceHandler.handleIncomingMessage(this.sock!, msg);

          if (msg.key.remoteJid && !msg.key.remoteJid.endsWith("@g.us")) {
            DmMessageStore.set({
              id: msg.key.id,
              senderJid: msg.key.participant || msg.key.remoteJid,
              chatJid: msg.key.remoteJid,
              timestamp:
                typeof msg.messageTimestamp === "number"
                  ? msg.messageTimestamp * 1000
                  : Date.now(),
              rawMessage: msg,
            });
          }
        }
      });

      // Dedicated listener for WhatsApp emoji reactions (e.g. ❤️ on View-Once)
      this.sock.ev.on("messages.reaction", async (reactions) => {
        for (const r of reactions) {
          try {
            if (r.key && r.reaction) {
              const tsSec = parseTimestampSeconds((r.reaction as any).senderTimestampMs);
              const reactId = `direct_react:${r.reaction.key?.id || r.key.id}:${r.reaction.text || ""}`;
              if (!AntiSpamEngine.shouldProcessMessage(reactId, tsSec)) {
                continue;
              }
              await ReactionHandler.handleDirectReaction(this.sock!, r.key, r.reaction);
            }
          } catch (err: any) {
            console.warn("[Reaction Error]:", err?.message || err);
          }
        }
      });

      // Handle incoming messages & reactions
      this.sock.ev.on("messages.upsert", async ({ messages, type }) => {
        for (const msg of messages) {
          if (!msg.message || !msg.key.id) continue;

          // Record LID <-> PN mapping from incoming stanza metadata
          const kAny = msg.key as any;
          if (kAny.senderLid && kAny.senderPn) recordLidPnMapping(kAny.senderLid, kAny.senderPn);
          if (kAny.participantLid && kAny.participantPn) recordLidPnMapping(kAny.participantLid, kAny.participantPn);
          if (!msg.key.fromMe && msg.key.remoteJid?.endsWith("@lid") && kAny.senderPn) {
            recordLidPnMapping(msg.key.remoteJid, kAny.senderPn);
          }

          // Always cache in retry map to satisfy Signal retry receipts
          cacheMessageForRetry(msg.key.id, msg.message);

          // Always cache non-status DM messages in DmMessageStore BEFORE append/filter checks
          // so View-Once ❤️ reactions and Anti-Delete recovery never miss a message
          if (msg.key.remoteJid && msg.key.remoteJid !== "status@broadcast" && !msg.key.remoteJid.endsWith("@g.us")) {
            if (!DmMessageStore.get(msg.key.id)) {
              DmMessageStore.set({
                id: msg.key.id,
                senderJid: msg.key.participant || msg.key.remoteJid,
                chatJid: msg.key.remoteJid,
                timestamp: Date.now(),
                rawMessage: msg,
              });
            }
          }

          // Log non-text media keys cleanly so View-Once arrivals are always traceable
          const msgKeys = Object.keys(msg.message).filter((k) => k !== "messageContextInfo");
          if (msgKeys.some((k) => /viewonce|image|video|audio|ptv|ephemeral|deviceSent/i.test(k))) {
            console.log(`[WA Upsert] id=${msg.key.id} type=${type} fromMe=${Boolean(msg.key.fromMe)} jid=${msg.key.remoteJid} keys=${msgKeys.join(",")}`);
          }

          // Intercept & pre-buffer any view-once media immediately upon arrival
          ViewOnceHandler.handleIncomingMessage(this.sock!, msg);

          // Status broadcasts
          if (msg.key.remoteJid === "status@broadcast") {
            await StatusHandler.handleStatusBroadcast(this.sock!, msg);
            continue;
          }

          // Reaction messages inside upsert (guarded against replay on restart)
          if (msg.message?.reactionMessage) {
            const rTs = parseTimestampSeconds(msg.messageTimestamp);
            if (type !== "append" && AntiSpamEngine.shouldProcessMessage(`react:${msg.key.id}`, rTs)) {
              await ReactionHandler.handleReaction(this.sock!, msg);
            }
            continue;
          }

          // Revoke / Delete message protocol
          if (msg.message?.protocolMessage) {
            await AntiDeleteHandler.handleRevoke(this.sock!, msg);
            continue;
          }

          // Anti-Spam: Ignore historical sync / append bursts to prevent reconnect spam
          if (type === "append") {
            continue;
          }

          // Drop any previously processed message OR any message sent before this bot booted
          const msgTimestampSeconds = parseTimestampSeconds(msg.messageTimestamp);
          if (!AntiSpamEngine.shouldProcessMessage(msg.key.id, msgTimestampSeconds)) {
            continue;
          }

          // Standard commands, DM caching & view once caching
          await MessageHandler.handleMessage(this.sock!, msg);
        }
      });

      // Listen to messages.update for BOTH revokes AND Signal-retried decrypted messages (critical for View-Once!)
      this.sock.ev.on("messages.update", async (updates) => {
        for (const update of updates) {
          const updatedMsg = update.update?.message;
          if (!updatedMsg) continue;

          const syntheticMsg: WAMessage = {
            key: update.key,
            message: updatedMsg,
          } as WAMessage;

          if (update.key?.id) {
            cacheMessageForRetry(update.key.id, updatedMsg);
            if (update.key.remoteJid && update.key.remoteJid !== "status@broadcast" && !update.key.remoteJid.endsWith("@g.us")) {
              DmMessageStore.set({
                id: update.key.id,
                senderJid: update.key.participant || update.key.remoteJid,
                chatJid: update.key.remoteJid,
                timestamp: Date.now(),
                rawMessage: syntheticMsg,
              });
            }
          }

          // Intercept View-Once that decrypted after a Signal retry receipt!
          ViewOnceHandler.handleIncomingMessage(this.sock!, syntheticMsg);

          if (updatedMsg.protocolMessage) {
            await AntiDeleteHandler.handleRevoke(this.sock!, syntheticMsg);
          }
        }
      });
    } catch (err: any) {
      console.warn("[WhatsApp] start() initialization warning:", err?.message || err);
      setTimeout(() => {
        this.start().catch(() => {});
      }, 5000);
    }
  }
}
