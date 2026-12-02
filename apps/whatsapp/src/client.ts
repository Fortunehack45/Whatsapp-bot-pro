import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  makeCacheableSignalKeyStore,
  WASocket,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  BufferJSON,
  proto,
  WAMessage,
} from "@whiskeysockets/baileys";
import { Boom } from "@hapi/boom";
import pino from "pino";
import qrcode from "qrcode-terminal";
import QRCode from "qrcode";
import path from "node:path";
import fs from "node:fs";
import {
  config,
  DmMessageStore,
  AntiSpamEngine,
  FirebaseBotService,
  getDataDir,
  isServerlessRuntime,
} from "@bot/core";
import { MessageHandler } from "./handlers/messageHandler.js";
import { ReactionHandler } from "./handlers/reactionHandler.js";
import { StatusHandler } from "./handlers/statusHandler.js";
import { AntiDeleteHandler } from "./handlers/antiDeleteHandler.js";
import { ViewOnceHandler } from "./handlers/viewOnceHandler.js";

const isServerless = isServerlessRuntime();
const DATA_ROOT = getDataDir();
const RETRY_STORE_FILE = path.join(DATA_ROOT, "retry_message_store.json");
const LID_PN_MAP_FILE = path.join(DATA_ROOT, "lid_pn_map.json");

// Persistent + in-memory message store for Baileys Signal E2EE retry requests
// Satisfying retry receipts across restarts eliminates "Waiting for this message. This may take a while."
const rawMessageCache = new Map<string, proto.IMessage>();
const retryCounterCache = new Map<string, number>();
const botSentMessageIds = new Set<string>();
const lidToPnMap = new Map<string, string>();

let retryPersistTimer: NodeJS.Timeout | null = null;
let lidMapPersistTimer: NodeJS.Timeout | null = null;
let cachesLoaded = false;

function loadPersistentCaches() {
  if (cachesLoaded) return;
  cachesLoaded = true;
  try {
    if (fs.existsSync(RETRY_STORE_FILE)) {
      const raw = fs.readFileSync(RETRY_STORE_FILE, "utf8");
      const parsed = JSON.parse(raw, BufferJSON.reviver) as Record<string, proto.IMessage>;
      if (parsed && typeof parsed === "object") {
        for (const [id, message] of Object.entries(parsed)) {
          if (id && message) rawMessageCache.set(id, message);
        }
      }
    }
  } catch (_) {}
  try {
    if (fs.existsSync(LID_PN_MAP_FILE)) {
      const raw = fs.readFileSync(LID_PN_MAP_FILE, "utf8");
      const parsed = JSON.parse(raw) as Record<string, string>;
      if (parsed && typeof parsed === "object") {
        for (const [lid, pn] of Object.entries(parsed)) {
          if (lid.endsWith("@lid") && pn.endsWith("@s.whatsapp.net")) {
            lidToPnMap.set(lid, pn);
          }
        }
      }
    }
  } catch (_) {}
}

function scheduleRetryStorePersist() {
  if (retryPersistTimer) return;
  retryPersistTimer = setTimeout(() => {
    retryPersistTimer = null;
    try {
      if (!fs.existsSync(DATA_ROOT)) fs.mkdirSync(DATA_ROOT, { recursive: true });
      const entries = Array.from(rawMessageCache.entries()).slice(-500);
      const obj: Record<string, proto.IMessage> = {};
      for (const [k, v] of entries) obj[k] = v;
      fs.writeFileSync(RETRY_STORE_FILE, JSON.stringify(obj, BufferJSON.replacer));
    } catch (_) {}
  }, 1500);
}

function scheduleLidMapPersist() {
  if (lidMapPersistTimer) return;
  lidMapPersistTimer = setTimeout(() => {
    lidMapPersistTimer = null;
    try {
      if (!fs.existsSync(DATA_ROOT)) fs.mkdirSync(DATA_ROOT, { recursive: true });
      const obj: Record<string, string> = {};
      for (const [k, v] of lidToPnMap.entries()) obj[k] = v;
      fs.writeFileSync(LID_PN_MAP_FILE, JSON.stringify(obj, null, 2));
    } catch (_) {}
  }, 1500);
}

/**
 * Return owner's canonical self-chat JID (@s.whatsapp.net preferred in Baileys v6
 * to avoid parallel meMsg/otherMsg encryption race on owner LID).
 */
export function getOwnerSelfJid(sock?: WASocket | null): string {
  const ownerPhone = sock?.user?.id ? sock.user.id.split(":")[0] : config.waOwnerNumber;
  if (ownerPhone) return `${ownerPhone}@s.whatsapp.net`;
  const ownerLid = sock?.user?.lid ? sock.user.lid.split(":")[0] + "@lid" : "";
  return ownerLid;
}

export function recordLidPnMapping(lid?: string | null, pn?: string | null) {
  if (!lid || !pn) return;
  loadPersistentCaches();
  const cleanLid = lid.split(":")[0];
  const cleanPn = pn.split(":")[0];
  if (cleanLid.endsWith("@lid") && cleanPn.endsWith("@s.whatsapp.net")) {
    if (lidToPnMap.get(cleanLid) !== cleanPn) {
      lidToPnMap.set(cleanLid, cleanPn);
      scheduleLidMapPersist();
    }
  }
}

export function resolvePreferredJid(jid: string, key?: any, ownerPhoneJid?: string, ownerLid?: string): string {
  if (!jid || jid.endsWith("@g.us") || jid === "status@broadcast") return jid;
  loadPersistentCaches();
  const clean = jid.split(":")[0];

  // Route owner's own LID ("Message yourself") to owner's @s.whatsapp.net
  // (avoids Baileys v6 messages-send.js user !== meUser parallel double-encryption bug on ownerLid)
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
  loadPersistentCaches();
  rawMessageCache.set(id, message);
  if (rawMessageCache.size > 3000) {
    const oldestKey = rawMessageCache.keys().next().value;
    if (oldestKey) rawMessageCache.delete(oldestKey);
  }
  scheduleRetryStorePersist();
}

export function getCachedRawMessage(id: string): proto.IMessage | undefined {
  loadPersistentCaches();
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

function getConfiguredBrowser(): { profile: "android" | "chrome"; tuple: [string, string, string] } {
  const mode = (process.env.WA_BROWSER_PROFILE || "android").toLowerCase();
  if (mode === "chrome" || mode === "web") {
    return { profile: "chrome", tuple: Browsers.ubuntu("Chrome") };
  }
  // Android Companion profile (proto.DeviceProps.PlatformType.ANDROID_PHONE = 16)
  // Enables full View-Once media delivery from WhatsApp servers (Baileys PR #2201 / Issue #2930)
  return { profile: "android", tuple: ["Android", "ANDROID_PHONE", "14.0"] };
}

export class WhatsAppClient {
  private static instance: WhatsAppClient | null = null;
  public sock: WASocket | null = null;
  private authDir = path.join(DATA_ROOT, "baileys_auth");
  private sendQueue: Promise<any> = Promise.resolve();
  private shuttingDown = false;
  private socketReadyResolvers: Array<() => void> = [];
  private isSocketReadyForPairing = false;
  private reconnectTimer: NodeJS.Timeout | null = null;

  public connectionStatus: "disconnected" | "connecting" | "connected" =
    "disconnected";
  public latestQr: string | null = null;
  public latestQrDataUrl: string | null = null;
  public activeUser: { id?: string; lid?: string; name?: string } | null = null;
  public latestPairingCode: string | null = null;
  public latestSessionBase64: string | null = null;
  public pairedProfile: "android" | "chrome" | "legacy-chrome" = "android";
  public lastDisconnectCode: number | null = null;
  public lastDisconnectReason: string | null = null;

  private notifySocketReady() {
    this.isSocketReadyForPairing = true;
    const resolvers = this.socketReadyResolvers.splice(0);
    for (const resolve of resolvers) {
      resolve();
    }
  }

  private waitForSocketReady(timeoutMs = 12000): Promise<void> {
    if (this.isSocketReadyForPairing) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const idx = this.socketReadyResolvers.indexOf(onReady);
        if (idx !== -1) this.socketReadyResolvers.splice(idx, 1);
        resolve();
      }, timeoutMs);
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      this.socketReadyResolvers.push(onReady);
    });
  }

  private clearStaleUnregisteredAuth() {
    try {
      const credsPath = path.join(this.authDir, "creds.json");
      if (!fs.existsSync(credsPath)) return;
      const raw = JSON.parse(fs.readFileSync(credsPath, "utf8"));
      // Only clear if NEITHER registered NOR account exists (leaves completed QR pair-success intact for 515 restart,
      // while removing poisoned half-paired creds.me left by expired requestPairingCode attempts).
      if (!raw?.registered && !raw?.account) {
        console.log("[WhatsApp] Clearing incomplete/expired unregistered auth state for a clean handshake...");
        fs.rmSync(this.authDir, { recursive: true, force: true });
        fs.mkdirSync(this.authDir, { recursive: true });
      }
    } catch (_) {}
  }

  private refreshSessionBase64() {
    try {
      const credsPath = path.join(this.authDir, "creds.json");
      if (fs.existsSync(credsPath)) {
        this.latestSessionBase64 = Buffer.from(fs.readFileSync(credsPath, "utf8")).toString("base64");
      }
    } catch (_) {}
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        oldSock.ev.removeAllListeners("connection.update");
        oldSock.ev.removeAllListeners("creds.update");
        oldSock.ev.removeAllListeners("messages.upsert");
        oldSock.ev.removeAllListeners("messages.reaction");
        oldSock.ev.removeAllListeners("messages.update");
        oldSock.ev.removeAllListeners("messaging-history.set");
        oldSock.ws?.close();
      } catch (_) {}
    }
    this.connectionStatus = "disconnected";
  }

  public get viewOnceStubCount(): number {
    return ViewOnceHandler.getStubCount();
  }

  public static getInstance(): WhatsAppClient {
    if (!this.instance) {
      this.instance = new WhatsAppClient();
    }
    return this.instance;
  }

  private getProfileMarkerPath(): string {
    return path.join(this.authDir, ".companion_profile");
  }

  private detectPairedProfile(configuredProfile: "android" | "chrome"): "android" | "chrome" | "legacy-chrome" {
    const markerPath = this.getProfileMarkerPath();
    const credsPath = path.join(this.authDir, "creds.json");
    if (fs.existsSync(markerPath)) {
      const saved = fs.readFileSync(markerPath, "utf8").trim();
      if (saved === "android") return "android";
      if (saved === "chrome") return "chrome";
    }
    // Existing creds created before our Android companion fix were paired as Chrome Web
    if (fs.existsSync(credsPath)) {
      return "legacy-chrome";
    }
    return configuredProfile;
  }

  /**
   * Reset ONLY the WhatsApp companion auth state (preserving Firebase DB, saved View-Once,
   * PFPs, deleted messages, and user accounts) and restart cleanly for fresh pairing.
   */
  public async resetAndRelinkSession(): Promise<void> {
    console.log("[WhatsApp] 🔄 Resetting WhatsApp companion session for fresh pairing...");
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    const oldSock = this.sock;
    this.sock = null;
    if (oldSock) {
      try {
        oldSock.ev.removeAllListeners("connection.update");
        oldSock.ev.removeAllListeners("creds.update");
        oldSock.ev.removeAllListeners("messages.upsert");
        oldSock.ev.removeAllListeners("messages.reaction");
        oldSock.ev.removeAllListeners("messages.update");
        oldSock.ev.removeAllListeners("messaging-history.set");
      } catch (_) {}
      try {
        await oldSock.logout().catch(() => {});
      } catch (_) {}
      try {
        oldSock.ws?.close();
      } catch (_) {}
    }

    this.connectionStatus = "disconnected";
    this.activeUser = null;
    this.latestQr = null;
    this.latestQrDataUrl = null;
    this.latestPairingCode = null;
    this.latestSessionBase64 = null;
    this.lastDisconnectCode = null;
    this.lastDisconnectReason = null;
    this.isSocketReadyForPairing = false;

    try {
      if (fs.existsSync(this.authDir)) {
        fs.rmSync(this.authDir, { recursive: true, force: true });
      }
      fs.mkdirSync(this.authDir, { recursive: true });
      const { profile } = getConfiguredBrowser();
      fs.writeFileSync(this.getProfileMarkerPath(), profile);
      this.pairedProfile = profile;
    } catch (err: any) {
      console.warn("[WhatsApp] Auth dir reset warning:", err?.message);
    }

    await this.start();
  }

  /**
   * Request a fresh 8-digit pairing code for the given phone number.
   * Always starts from a clean unregistered socket so WhatsApp never rejects stale/expired handshakes.
   */
  public async requestPairingCode(phoneNumber: string): Promise<string> {
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    if (!cleanNumber || cleanNumber.length < 8) {
      throw new Error(
        "Invalid phone number. Please include your country code without '+' (e.g. 2348012345678)."
      );
    }

    // Prevent accidental 401 logout if the session is already authenticated
    if (this.connectionStatus === "connected" && this.sock?.authState.creds.registered) {
      throw new Error(
        "WhatsApp is already connected! Click 'Re-Link' first if you want to pair a new session."
      );
    }

    // Always start a clean unregistered socket before requesting a pairing code.
    // Reusing an old socket that already timed out or already called requestPairingCode() causes
    // WhatsApp to reject the code with "Couldn't link device".
    console.log(`[WhatsApp] Initializing fresh socket for pairing +${cleanNumber}...`);
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.latestPairingCode = null;
    this.latestQr = null;
    this.latestQrDataUrl = null;
    this.clearStaleUnregisteredAuth();

    await this.start({ skipSessionEnvRestore: true });
    await this.waitForSocketReady(12000);

    if (!this.sock) {
      throw new Error("Unable to establish WhatsApp socket connection. Please try again.");
    }

    if (this.connectionStatus === "connected" && this.sock.authState.creds.registered) {
      throw new Error("WhatsApp is already connected.");
    }

    try {
      const { profile } = getConfiguredBrowser();
      try {
        fs.writeFileSync(this.getProfileMarkerPath(), profile);
        this.pairedProfile = profile;
      } catch (_) {}

      const rawCode = await this.sock.requestPairingCode(cleanNumber);
      const formatted = rawCode?.match(/.{1,4}/g)?.join("-") || rawCode;
      this.latestPairingCode = formatted;

      console.log("\n=======================================================");
      console.log(`📱 WhatsApp Pairing Code (${profile.toUpperCase()} Companion) for +${cleanNumber}: ${formatted}`);
      console.log("Enter this code in WhatsApp > Linked Devices > Link with phone number");
      console.log("=======================================================\n");

      return formatted;
    } catch (err: any) {
      console.error(`[WhatsApp] Pairing Code Error for +${cleanNumber}:`, err.message);
      this.lastDisconnectReason = err?.message || "Pairing code request failed";
      if (err.message?.includes("Connection Closed")) {
        await this.start({ skipSessionEnvRestore: true });
        throw new Error(
          "Connection refreshed. Please click 'Get Code' again."
        );
      }
      throw err;
    }
  }

  public async start(options?: { skipSessionEnvRestore?: boolean }) {
    try {
      WhatsAppClient.instance = this;
      this.shuttingDown = false;
      this.isSocketReadyForPairing = false;
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      loadPersistentCaches();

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

      // Clean up any leftover unregistered creds from a previous expired pairing attempt
      this.clearStaleUnregisteredAuth();

      // Restore credentials from environment variable if present (useful for Vercel/Render Free tier)
      const sessionEnv = process.env.WA_SESSION_DATA || process.env.SESSION_ID;
      const credsPath = path.join(this.authDir, "creds.json");
      if (!options?.skipSessionEnvRestore && sessionEnv && !fs.existsSync(credsPath)) {
        try {
          const jsonStr = Buffer.from(sessionEnv.trim(), "base64").toString("utf8");
          const parsed = JSON.parse(jsonStr);
          if (parsed?.registered || parsed?.account) {
            fs.writeFileSync(credsPath, jsonStr);
            console.log("✅ [WhatsApp] Successfully restored credentials from WA_SESSION_DATA environment variable!");
          } else {
            console.warn("[WhatsApp] Ignored unregistered WA_SESSION_DATA (pair first, then copy WA_SESSION_DATA).");
          }
        } catch (e: any) {
          console.warn("[WhatsApp] Could not restore from WA_SESSION_DATA:", e.message);
        }
      }

      const browserConfig = getConfiguredBrowser();
      this.pairedProfile = this.detectPairedProfile(browserConfig.profile);

      const { state, saveCreds } = await useMultiFileAuthState(this.authDir);

      // Cache existing session base64 if creds exist and are registered
      if (fs.existsSync(credsPath) && state.creds.registered) {
        this.refreshSessionBase64();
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
        } catch (_) {}
      }

      const logger = pino({ level: "silent" });
      this.connectionStatus = "connecting";

      this.sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: false,
        auth: {
          creds: state.creds,
          // Cacheable Signal key store prevents concurrent ratchet corruption ("Bad MAC" / "Waiting for this message")
          keys: makeCacheableSignalKeyStore(state.keys, logger),
        },
        browser: browserConfig.tuple,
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
        // Persistent getMessage satisfies WhatsApp retry receipts across restarts, eliminating "Waiting for this message"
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

      // Serialize ALL outgoing sendMessage calls through a single FIFO queue so two messages
      // never mutate the owner's primary-phone Signal ratchet concurrently (fixes Bad MAC!)
      const rawSendMessage = this.sock.sendMessage.bind(this.sock);
      this.sock.sendMessage = ((...args: Parameters<WASocket["sendMessage"]>) => {
        const task = this.sendQueue
          .catch(() => {})
          .then(async () => {
            const sent = await rawSendMessage(...args);
            if (sent?.key?.id) {
              trackBotSentMessage(sent.key.id);
              if (sent.message) {
                cacheMessageForRetry(sent.key.id, sent.message);
              }
            }
            return sent;
          });
        this.sendQueue = task.catch(() => {});
        return task;
      }) as WASocket["sendMessage"];

      // Handle credentials update and keep latestSessionBase64 fresh for Dashboard export
      this.sock.ev.on("creds.update", async () => {
        await saveCreds();
        if (this.sock?.authState.creds.registered) {
          this.refreshSessionBase64();
        }
      });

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
          this.notifySocketReady();
          try {
            fs.writeFileSync(this.getProfileMarkerPath(), browserConfig.profile);
            this.pairedProfile = browserConfig.profile;
          } catch (_) {}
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

        if (connection === "close") {
          this.connectionStatus = "disconnected";
          this.activeUser = null;
          this.isSocketReadyForPairing = false;
          this.latestQr = null;
          this.latestQrDataUrl = null;
          this.latestPairingCode = null;

          const errBoom = lastDisconnect?.error as Boom | undefined;
          const statusCode = errBoom?.output?.statusCode;
          this.lastDisconnectCode = statusCode ?? null;
          this.lastDisconnectReason = errBoom?.message || null;

          const isRestartRequired = statusCode === DisconnectReason.restartRequired; // 515 (normal right after pairing!)
          const isLoggedOut = statusCode === DisconnectReason.loggedOut; // 401
          const shouldReconnect = !this.shuttingDown && !isServerless && !isLoggedOut;

          console.log(
            `[WhatsApp] Connection closed (code: ${statusCode}, reason: ${this.lastDisconnectReason || "unknown"}). Reconnecting: ${shouldReconnect}`
          );

          if (this.shuttingDown || isServerless) {
            return;
          }

          if (shouldReconnect) {
            // Fast 1s reconnect on 515 (post-pairing handshake), 3s on general drops
            const delayMs = isRestartRequired ? 1000 : 3000;
            this.reconnectTimer = setTimeout(() => {
              if (this.shuttingDown) return;
              this.start().catch((err) => {
                console.warn("[WhatsApp] Reconnect retry error:", err?.message || err);
              });
            }, delayMs);
          } else {
            console.log("[WhatsApp] Logged out (401). Resetting session credentials.");
            try {
              fs.rmSync(this.authDir, { recursive: true, force: true });
            } catch (_) {}
            this.reconnectTimer = setTimeout(() => {
              if (this.shuttingDown) return;
              this.start({ skipSessionEnvRestore: true }).catch((err) => {
                console.warn("[WhatsApp] Reconnect after logout retry error:", err?.message || err);
              });
            }, 3000);
          }
        } else if (connection === "open") {
          this.connectionStatus = "connected";
          this.latestQr = null;
          this.latestQrDataUrl = null;
          this.latestPairingCode = null;
          this.lastDisconnectCode = null;
          this.lastDisconnectReason = null;
          this.activeUser = this.sock?.user || null;
          this.refreshSessionBase64();
          // Anchor boot cutoff so any queued offline messages from before reconnect never re-run
          AntiSpamEngine.setBootTime(Date.now());

          const userNumber = this.sock?.user?.id ? this.sock.user.id.split(":")[0] : "Bot";
          console.log(
            `\n✅ [WhatsApp] Connected successfully as ${this.sock?.user?.name || "Bot"} (+${userNumber}) [Profile: ${this.pairedProfile}]`
          );
          console.log(`🤖 Bot Name: ${config.botName} | Prefix: ${config.botPrefix}\n`);
          if (this.pairedProfile === "legacy-chrome") {
            console.log(
              `💡 [ViewOnce] Tip: This session was originally paired as Chrome Web. If WhatsApp withholds View-Once media, click "Re-Link as Android Companion" in your Dashboard.`
            );
          }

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
          if (!msg.key?.id) continue;

          // Inspect stubbed messages BEFORE skipping `!msg.message` so View-Once stubs & Ciphertext errors are visible!
          if (!msg.message) {
            const isNewsletter = msg.key.remoteJid?.endsWith("@newsletter");
            if (!isNewsletter) {
              if ((msg.key as any)?.isViewOnce) {
                ViewOnceHandler.handleIncomingMessage(this.sock!, msg);
                // Best-effort PDO placeholder resend request to primary phone
                try {
                  await (this.sock as any)?.requestPlaceholderResend?.(msg.key);
                } catch (_) {}
              } else if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
                console.log(
                  `[WA Stub] CIPHERTEXT id=${msg.key.id} jid=${msg.key.remoteJid} params=${(msg.messageStubParameters || []).join(",")}`
                );
              }
            }
            continue;
          }

          // Record LID <-> PN mapping from incoming stanza metadata
          const kAny = msg.key as any;
          if (kAny.senderLid && kAny.senderPn) recordLidPnMapping(kAny.senderLid, kAny.senderPn);
          if (kAny.participantLid && kAny.participantPn) recordLidPnMapping(kAny.participantLid, kAny.participantPn);
          if (!msg.key.fromMe && msg.key.remoteJid?.endsWith("@lid") && kAny.senderPn) {
            recordLidPnMapping(msg.key.remoteJid, kAny.senderPn);
          }

          // Always cache in persistent retry map to satisfy Signal retry receipts
          cacheMessageForRetry(msg.key.id, msg.message);

          // Always cache non-status DM messages in DmMessageStore BEFORE append/filter checks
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

          // Log non-newsletter media keys cleanly so View-Once arrivals are always traceable
          if (!msg.key.remoteJid?.endsWith("@newsletter")) {
            const msgKeys = Object.keys(msg.message).filter((k) => k !== "messageContextInfo");
            if (
              (msg.key as any)?.isViewOnce ||
              msgKeys.some((k) => /viewonce|image|video|audio|ptv|ephemeral|deviceSent/i.test(k))
            ) {
              console.log(
                `[WA Upsert] id=${msg.key.id} type=${type} fromMe=${Boolean(msg.key.fromMe)} isVO=${Boolean(
                  (msg.key as any)?.isViewOnce
                )} jid=${msg.key.remoteJid} keys=${msgKeys.join(",")}`
              );
            }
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
