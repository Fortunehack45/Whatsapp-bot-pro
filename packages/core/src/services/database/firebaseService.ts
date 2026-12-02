import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import axios from "axios";
import { getDataDir, isServerlessRuntime } from "../../config/index.js";

export interface UserRecord {
  uid: string;
  email: string;
  displayName: string;
  passwordHash?: string;
  passwordSalt?: string;
  createdAt: number;
  role: "admin" | "user";
}

export type PublicUserRecord = Omit<UserRecord, "passwordHash" | "passwordSalt">;

export interface LinkedNumberRecord {
  phoneNumber: string;
  userId: string;
  label?: string;
  pushName?: string;
  status: "connected" | "disconnected" | "connecting";
  linkedAt: number;
  lastActive: number;
  sessionBase64?: string;
  disabledCommands?: string[];
  contactSettings?: Record<string, { disabledCommands: string[] }>;
}

export interface DeletedMessageRecord {
  id: string;
  phoneNumber: string;
  senderJid: string;
  senderNumber: string;
  chatJid: string;
  timestamp: number;
  text?: string;
  mediaType?: "image" | "video" | "audio" | "sticker" | "document";
  mediaBase64?: string;
  caption?: string;
  deletedAt: number;
}

export interface SavedPfpRecord {
  id: string;
  phoneNumber: string;
  targetNumber: string;
  targetJid: string;
  timestamp: number;
  imageBase64: string;
  caption?: string;
}

export interface SavedViewOnceRecord {
  id: string;
  phoneNumber: string;
  senderJid: string;
  senderNumber: string;
  fromChatJid: string;
  mediaType: "image" | "video" | "audio";
  mediaBase64: string;
  caption?: string;
  timestamp: number;
  savedAt: number;
}

export type ChatSourceType = "group" | "dm" | "self";
export type FeatureCategory = "media" | "privacy" | "ai" | "other";

export interface AnalyticsEventRecord {
  type: "command" | "deleted" | "viewonce" | "pfp";
  phoneNumber: string;
  chatType: ChatSourceType;
  category: FeatureCategory;
  command?: string;
  timestamp: number;
}

interface BotDatabaseSchema {
  users: Record<string, UserRecord>;
  numbers: Record<string, LinkedNumberRecord>;
  deletedMessages: Record<string, DeletedMessageRecord[]>;
  savedViewOnce: Record<string, SavedViewOnceRecord[]>;
  savedPfps: Record<string, SavedPfpRecord[]>;
  welcomedUsers: Record<string, number>;
  events: AnalyticsEventRecord[];
  stats: {
    commandsExecuted: number;
    commandBreakdown: Record<string, number>;
    lastReset: number;
  };
}

function hashPassword(password: string, salt?: string): { hash: string; salt: string } {
  const actualSalt = salt || crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, actualSalt, 32).toString("hex");
  return { hash, salt: actualSalt };
}

function verifyPassword(password: string, hash: string, salt: string): boolean {
  const derived = crypto.scryptSync(password, salt, 32);
  const stored = Buffer.from(hash, "hex");
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function sanitizeUser(user: UserRecord): PublicUserRecord {
  const { passwordHash: _h, passwordSalt: _s, ...pub } = user;
  return pub;
}

export class FirebaseBotService {
  private static readonly LOCAL_DB_PATH = path.join(getDataDir(), "firebase_local_db.json");

  private static db: BotDatabaseSchema = {
    users: {},
    numbers: {},
    deletedMessages: {},
    savedViewOnce: {},
    savedPfps: {},
    welcomedUsers: {},
    events: [],
    stats: { commandsExecuted: 0, commandBreakdown: {}, lastReset: Date.now() },
  };

  private static initialized = false;
  private static initialHydratePromise: Promise<void> | null = null;
  private static pendingPushPromise: Promise<void> | null = null;
  private static lastCloudHydrateAt = 0;

  private static getFirebaseDbUrl(): string {
    return (process.env.FIREBASE_DATABASE_URL || "").replace(/\/+$/, "");
  }

  private static getFirebaseAuthParam(): string {
    const secret = process.env.FIREBASE_AUTH_SECRET || process.env.FIREBASE_DATABASE_SECRET || "";
    return secret ? `?auth=${encodeURIComponent(secret)}` : "";
  }

  public static isCloudSynced(): boolean {
    return Boolean(this.getFirebaseDbUrl());
  }

  public static init() {
    if (this.initialized) return;
    this.initialized = true;

    try {
      const dir = path.dirname(this.LOCAL_DB_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      if (fs.existsSync(this.LOCAL_DB_PATH)) {
        const raw = fs.readFileSync(this.LOCAL_DB_PATH, "utf8");
        const parsed = JSON.parse(raw);
        this.db = {
          users: parsed.users || {},
          numbers: parsed.numbers || {},
          deletedMessages: parsed.deletedMessages || {},
          savedViewOnce: parsed.savedViewOnce || {},
          savedPfps: parsed.savedPfps || {},
          welcomedUsers: parsed.welcomedUsers || {},
          events: Array.isArray(parsed.events) ? parsed.events : [],
          stats: {
            commandsExecuted: parsed.stats?.commandsExecuted || 0,
            commandBreakdown: parsed.stats?.commandBreakdown || {},
            lastReset: parsed.stats?.lastReset || Date.now(),
          },
        };
      }
    } catch (_) {}

    // Initialize default admin user if none exists
    if (Object.keys(this.db.users).length === 0) {
      const { hash, salt } = hashPassword("admin123");
      this.db.users["admin_default"] = {
        uid: "admin_default",
        email: "admin@omnibot.io",
        displayName: "Bot Administrator",
        passwordHash: hash,
        passwordSalt: salt,
        createdAt: Date.now(),
        role: "admin",
      };
      this.persist();
    }

    // Hydrate from Firebase Realtime Database if configured
    if (this.isCloudSynced()) {
      this.initialHydratePromise = this.pullFromCloud().catch(() => {});
    }
  }

  /**
   * Ensure Firebase cloud state has been hydrated (essential on Vercel/Serverless cold starts)
   */
  public static async ensureReady(): Promise<void> {
    this.init();
    if (!this.isCloudSynced()) return;
    if (this.initialHydratePromise) {
      await this.initialHydratePromise;
      this.initialHydratePromise = null;
      return;
    }
    // On serverless warm invocations, refresh cloud state if older than 10s
    if (isServerlessRuntime() && Date.now() - this.lastCloudHydrateAt > 10_000) {
      await this.pullFromCloud();
    }
  }

  /**
   * Wait for any in-flight Firebase cloud write to complete (essential before serverless responses end)
   */
  public static async flushToCloud(): Promise<void> {
    if (this.pendingPushPromise) {
      await this.pendingPushPromise;
    }
  }

  private static async pullFromCloud() {
    const baseUrl = this.getFirebaseDbUrl();
    if (!baseUrl) return;
    try {
      const res = await axios.get(
        `${baseUrl}/omnibot_db.json${this.getFirebaseAuthParam()}`,
        { timeout: 8000 }
      );
      this.lastCloudHydrateAt = Date.now();
      if (res.data && typeof res.data === "object") {
        this.db = {
          users: { ...this.db.users, ...(res.data.users || {}) },
          numbers: { ...this.db.numbers, ...(res.data.numbers || {}) },
          deletedMessages: { ...this.db.deletedMessages, ...(res.data.deletedMessages || {}) },
          savedViewOnce: { ...this.db.savedViewOnce, ...(res.data.savedViewOnce || {}) },
          savedPfps: { ...this.db.savedPfps, ...(res.data.savedPfps || {}) },
          welcomedUsers: { ...this.db.welcomedUsers, ...(res.data.welcomedUsers || {}) },
          events: Array.isArray(res.data.events) ? res.data.events : this.db.events,
          stats: {
            commandsExecuted: Math.max(
              this.db.stats.commandsExecuted,
              res.data.stats?.commandsExecuted || 0
            ),
            commandBreakdown: {
              ...this.db.stats.commandBreakdown,
              ...(res.data.stats?.commandBreakdown || {}),
            },
            lastReset: res.data.stats?.lastReset || this.db.stats.lastReset,
          },
        };
        this.persistLocalOnly();
      }
    } catch (err: any) {
      console.warn("[Firebase] Cloud hydrate notice:", err?.message || err);
    }
  }

  private static async pushToCloud() {
    const baseUrl = this.getFirebaseDbUrl();
    if (!baseUrl) return;
    try {
      await axios.put(
        `${baseUrl}/omnibot_db.json${this.getFirebaseAuthParam()}`,
        this.db,
        { timeout: 10000 }
      );
    } catch (err: any) {
      console.warn("[Firebase] Cloud sync notice:", err?.message || err);
    }
  }

  private static persistLocalOnly() {
    try {
      const dir = path.dirname(this.LOCAL_DB_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.LOCAL_DB_PATH, JSON.stringify(this.db, null, 2));
    } catch (_) {}
  }

  private static persist() {
    this.persistLocalOnly();
    if (this.isCloudSynced()) {
      this.pendingPushPromise = this.pushToCloud()
        .catch(() => {})
        .finally(() => {
          this.pendingPushPromise = null;
        });
    }
  }

  /**
   * Register a new user with Gmail and password (hashed with scrypt)
   */
  public static async registerUser(input: {
    email: string;
    password: string;
    displayName?: string;
  }): Promise<PublicUserRecord> {
    this.init();
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes("@")) {
      throw new Error("A valid email address is required.");
    }
    if (!input.password || input.password.length < 6) {
      throw new Error("Password must be at least 6 characters.");
    }

    const existing = Object.values(this.db.users).find(
      (u) => u.email.toLowerCase() === email
    );
    if (existing) {
      throw new Error("An account with this email already exists. Please sign in.");
    }

    const uid = "usr_" + crypto.createHash("sha256").update(email).digest("hex").slice(0, 12);
    const { hash, salt } = hashPassword(input.password);
    const record: UserRecord = {
      uid,
      email,
      displayName: (input.displayName || "").trim() || email.split("@")[0],
      passwordHash: hash,
      passwordSalt: salt,
      createdAt: Date.now(),
      role: "user",
    };

    this.db.users[uid] = record;
    this.persist();
    return sanitizeUser(record);
  }

  /**
   * Authenticate an existing user with Gmail and password
   */
  public static async authenticateUser(input: {
    email: string;
    password: string;
  }): Promise<PublicUserRecord> {
    this.init();
    const email = input.email.trim().toLowerCase();
    if (!email || !email.includes("@")) {
      throw new Error("A valid email address is required.");
    }
    if (!input.password) {
      throw new Error("Password is required.");
    }

    const user = Object.values(this.db.users).find(
      (u) => u.email.toLowerCase() === email
    );
    if (!user) {
      throw new Error("Account not found. Please create an account first.");
    }

    if (user.passwordHash && user.passwordSalt) {
      if (!verifyPassword(input.password, user.passwordHash, user.passwordSalt)) {
        throw new Error("Incorrect password. Please try again.");
      }
    }

    return sanitizeUser(user);
  }

  /**
   * Save or update a registered user (admin/internal helper)
   */
  public static async saveUser(user: {
    uid: string;
    email: string;
    displayName?: string;
    password?: string;
    role?: "admin" | "user";
  }): Promise<PublicUserRecord> {
    this.init();
    const existing = this.db.users[user.uid];
    const passData = user.password
      ? hashPassword(user.password)
      : existing?.passwordHash && existing?.passwordSalt
        ? { hash: existing.passwordHash, salt: existing.passwordSalt }
        : undefined;

    const record: UserRecord = {
      uid: user.uid,
      email: user.email.toLowerCase(),
      displayName: user.displayName || existing?.displayName || user.email.split("@")[0],
      passwordHash: passData?.hash,
      passwordSalt: passData?.salt,
      createdAt: existing?.createdAt || Date.now(),
      role: user.role || existing?.role || (Object.keys(this.db.users).length === 0 ? "admin" : "user"),
    };

    this.db.users[user.uid] = record;
    this.persist();
    return sanitizeUser(record);
  }

  /**
   * Get user by UID
   */
  public static getUser(uid: string): PublicUserRecord | undefined {
    this.init();
    const u = this.db.users[uid];
    return u ? sanitizeUser(u) : undefined;
  }

  /**
   * Get all registered users (for Admin Panel, without password hashes)
   */
  public static getAllUsers(): PublicUserRecord[] {
    this.init();
    return Object.values(this.db.users).map(sanitizeUser);
  }

  /**
   * Link a WhatsApp phone number under a user account
   */
  public static async linkWhatsAppNumber(
    userId: string,
    phoneNumber: string,
    metadata?: Partial<LinkedNumberRecord>
  ): Promise<LinkedNumberRecord> {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    const existing = this.db.numbers[cleanNumber];

    const record: LinkedNumberRecord = {
      phoneNumber: cleanNumber,
      userId: existing?.userId && existing.userId !== "admin_default" ? existing.userId : userId,
      label: metadata?.label || existing?.label || `WhatsApp +${cleanNumber}`,
      pushName: metadata?.pushName || existing?.pushName || "Bot Line",
      status: metadata?.status || "connected",
      linkedAt: existing?.linkedAt || Date.now(),
      lastActive: Date.now(),
      sessionBase64: metadata?.sessionBase64 || existing?.sessionBase64,
      disabledCommands: metadata?.disabledCommands || existing?.disabledCommands || [],
      contactSettings: metadata?.contactSettings || existing?.contactSettings || {},
    };

    this.db.numbers[cleanNumber] = record;
    this.persist();
    return record;
  }

  /**
   * Get all WhatsApp numbers linked to a specific user (admins also see default primary lines)
   */
  public static getUserNumbers(userId: string): LinkedNumberRecord[] {
    this.init();
    const user = this.db.users[userId];
    if (user?.role === "admin" || userId === "admin_default") {
      return Object.values(this.db.numbers);
    }
    return Object.values(this.db.numbers).filter((n) => n.userId === userId);
  }

  /**
   * Get a single number record
   */
  public static getNumber(phoneNumber: string): LinkedNumberRecord | undefined {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    return this.db.numbers[cleanNumber];
  }

  /**
   * Get all connected numbers across the platform (for Admin Panel)
   */
  public static getAllConnectedNumbers(): LinkedNumberRecord[] {
    this.init();
    return Object.values(this.db.numbers);
  }

  /**
   * Store an intercepted deleted message under the active WhatsApp number
   */
  public static async recordDeletedMessage(
    phoneNumber: string,
    message: Omit<DeletedMessageRecord, "phoneNumber" | "deletedAt">
  ): Promise<DeletedMessageRecord> {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");

    const record: DeletedMessageRecord = {
      ...message,
      phoneNumber: cleanNumber,
      deletedAt: Date.now(),
    };

    if (!this.db.deletedMessages[cleanNumber]) {
      this.db.deletedMessages[cleanNumber] = [];
    }

    // Deduplicate by message ID
    const existingIdx = this.db.deletedMessages[cleanNumber].findIndex((m) => m.id === record.id);
    if (existingIdx !== -1) {
      this.db.deletedMessages[cleanNumber][existingIdx] = record;
    } else {
      this.db.deletedMessages[cleanNumber].unshift(record);
      if (this.db.deletedMessages[cleanNumber].length > 200) {
        this.db.deletedMessages[cleanNumber].pop();
      }
      const isViewOnce = (record.caption || "").toLowerCase().includes("view-once");
      this.recordEvent({
        type: isViewOnce ? "viewonce" : "deleted",
        phoneNumber: cleanNumber,
        chatType: record.chatJid.endsWith("@g.us") ? "group" : "dm",
        category: "privacy",
        timestamp: record.deletedAt,
      });
    }

    this.persist();
    return record;
  }

  /**
   * Get deleted messages for a specific phone number
   */
  public static getDeletedMessages(phoneNumber: string): DeletedMessageRecord[] {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    return this.db.deletedMessages[cleanNumber] || [];
  }

  /**
   * Store a decrypted View-Once photo, video, or voice note in the dedicated View-Once Vault
   */
  public static async saveViewOnceMedia(
    phoneNumber: string,
    item: Omit<SavedViewOnceRecord, "phoneNumber" | "savedAt">
  ): Promise<SavedViewOnceRecord> {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    if (!this.db.savedViewOnce) this.db.savedViewOnce = {};
    if (!this.db.savedViewOnce[cleanNumber]) this.db.savedViewOnce[cleanNumber] = [];

    const record: SavedViewOnceRecord = {
      ...item,
      phoneNumber: cleanNumber,
      savedAt: Date.now(),
    };

    const existingIdx = this.db.savedViewOnce[cleanNumber].findIndex((v) => v.id === record.id);
    if (existingIdx !== -1) {
      this.db.savedViewOnce[cleanNumber][existingIdx] = record;
    } else {
      this.db.savedViewOnce[cleanNumber].unshift(record);
      if (this.db.savedViewOnce[cleanNumber].length > 150) {
        this.db.savedViewOnce[cleanNumber].pop();
      }
      this.recordEvent({
        type: "viewonce",
        phoneNumber: cleanNumber,
        chatType: record.fromChatJid.endsWith("@g.us") ? "group" : "dm",
        category: "privacy",
        command: "save",
        timestamp: record.savedAt,
      });
    }

    this.persist();
    return record;
  }

  /**
   * Get saved View-Once items for a specific WhatsApp number
   */
  public static getSavedViewOnce(phoneNumber: string): SavedViewOnceRecord[] {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    return this.db.savedViewOnce?.[cleanNumber] || [];
  }

  /**
   * Store a saved profile picture under the WhatsApp number's gallery
   */
  public static async saveProfilePicture(
    phoneNumber: string,
    pfp: Omit<SavedPfpRecord, "phoneNumber">
  ): Promise<SavedPfpRecord> {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");

    const record: SavedPfpRecord = {
      ...pfp,
      phoneNumber: cleanNumber,
    };

    if (!this.db.savedPfps[cleanNumber]) {
      this.db.savedPfps[cleanNumber] = [];
    }

    this.db.savedPfps[cleanNumber].unshift(record);
    if (this.db.savedPfps[cleanNumber].length > 100) {
      this.db.savedPfps[cleanNumber].pop();
    }

    this.recordEvent({
      type: "pfp",
      phoneNumber: cleanNumber,
      chatType: "dm",
      category: "privacy",
      command: "savepfp",
      timestamp: record.timestamp || Date.now(),
    });

    this.persist();
    return record;
  }

  /**
   * Get saved profile pictures for a specific phone number
   */
  public static getSavedProfilePictures(phoneNumber: string): SavedPfpRecord[] {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    return this.db.savedPfps[cleanNumber] || [];
  }

  /**
   * Update global disabled commands for a phone number
   */
  public static updateGlobalDisabledCommands(phoneNumber: string, disabledCommands: string[]) {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    const numberRecord = this.db.numbers[cleanNumber];
    if (numberRecord) {
      numberRecord.disabledCommands = disabledCommands;
      this.persist();
    }
  }

  /**
   * Update per-contact command settings
   */
  public static updateContactCommandSettings(
    phoneNumber: string,
    contactJid: string,
    disabledCommands: string[]
  ) {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    let numberRecord = this.db.numbers[cleanNumber];
    if (!numberRecord) {
      numberRecord = {
        phoneNumber: cleanNumber,
        userId: "admin_default",
        label: `WhatsApp +${cleanNumber}`,
        status: "connected",
        linkedAt: Date.now(),
        lastActive: Date.now(),
        disabledCommands: [],
        contactSettings: {},
      };
      this.db.numbers[cleanNumber] = numberRecord;
    }

    if (!numberRecord.contactSettings) {
      numberRecord.contactSettings = {};
    }

    // Normalize bare phone numbers to @s.whatsapp.net
    const normalizedJid = contactJid.includes("@")
      ? contactJid
      : `${contactJid.replace(/\D/g, "")}@s.whatsapp.net`;

    if (disabledCommands.length === 0) {
      delete numberRecord.contactSettings[normalizedJid];
    } else {
      numberRecord.contactSettings[normalizedJid] = { disabledCommands };
    }
    this.persist();
  }

  /**
   * Check if a command is disabled for a given contact or number
   */
  public static isCommandDisabled(phoneNumber: string, contactJid: string, command: string): boolean {
    this.init();
    const cleanNumber = phoneNumber.replace(/\D/g, "");
    const numberRecord = this.db.numbers[cleanNumber];
    if (!numberRecord) return false;

    const cmd = command.toLowerCase();

    // 1. Check global disabled commands for this number
    if (numberRecord.disabledCommands?.includes(cmd)) {
      return true;
    }

    // 2. Check contact-specific disabled commands (match exact JID or phone prefix)
    const normalizedJid = contactJid.split(":")[0];
    const basePhoneJid = `${contactJid.split("@")[0].split(":")[0]}@s.whatsapp.net`;
    if (
      numberRecord.contactSettings?.[contactJid]?.disabledCommands?.includes(cmd) ||
      numberRecord.contactSettings?.[normalizedJid]?.disabledCommands?.includes(cmd) ||
      numberRecord.contactSettings?.[basePhoneJid]?.disabledCommands?.includes(cmd)
    ) {
      return true;
    }

    return false;
  }

  private static classifyCommand(command?: string): FeatureCategory {
    const cmd = (command || "").toLowerCase();
    if (["play", "song", "music", "spotify", "video", "yt", "tiktok", "ig", "fb", "x", "movie", "apk"].includes(cmd)) {
      return "media";
    }
    if (["save", "savepfp", "savepp", "pfp", "pp"].includes(cmd)) {
      return "privacy";
    }
    if (["ai", "gpt", "bot", "news"].includes(cmd)) {
      return "ai";
    }
    return "other";
  }

  public static recordEvent(event: AnalyticsEventRecord) {
    this.init();
    if (!Array.isArray(this.db.events)) this.db.events = [];
    this.db.events.push(event);
    if (this.db.events.length > 2000) {
      this.db.events = this.db.events.slice(-2000);
    }
  }

  /**
   * Check whether a user (JID or Telegram ID) has already received the first-time welcome message
   */
  public static hasBeenWelcomed(userKey: string): boolean {
    this.init();
    const clean = userKey.split(":")[0].trim().toLowerCase();
    return Boolean(this.db.welcomedUsers?.[clean]);
  }

  /**
   * Mark a user as welcomed so they only receive the welcome message once
   */
  public static markWelcomed(userKey: string) {
    this.init();
    const clean = userKey.split(":")[0].trim().toLowerCase();
    if (!this.db.welcomedUsers) this.db.welcomedUsers = {};
    this.db.welcomedUsers[clean] = Date.now();
    this.persist();
  }

  /**
   * Increment command execution counter for real-time analytics
   */
  public static incrementCommandCount(
    command?: string,
    chatType: ChatSourceType = "dm",
    phoneNumber = ""
  ) {
    this.init();
    this.db.stats.commandsExecuted++;
    const cmd = command ? command.toLowerCase() : undefined;
    if (cmd) {
      this.db.stats.commandBreakdown[cmd] = (this.db.stats.commandBreakdown[cmd] || 0) + 1;
    }
    this.recordEvent({
      type: "command",
      phoneNumber: phoneNumber.replace(/\D/g, ""),
      chatType,
      category: this.classifyCommand(cmd),
      command: cmd,
      timestamp: Date.now(),
    });
    this.persist();
  }

  /**
   * Compute 100% real analytics from recorded events (zero fake/demo data)
   */
  public static getAnalyticsSummary(filters?: {
    range?: "24h" | "7d" | "30d";
    phoneNumber?: string;
    chatType?: "all" | ChatSourceType;
    feature?: "all" | FeatureCategory;
  }) {
    this.init();
    const range = filters?.range || "30d";
    const phone = (filters?.phoneNumber || "").replace(/\D/g, "");
    const chatFilter = filters?.chatType || "all";
    const featureFilter = filters?.feature || "all";

    const now = Date.now();
    const windowMs =
      range === "24h"
        ? 24 * 60 * 60 * 1000
        : range === "7d"
          ? 7 * 24 * 60 * 60 * 1000
          : 30 * 24 * 60 * 60 * 1000;
    const cutoff = now - windowMs;

    const events = (this.db.events || []).filter((e) => {
      if (e.timestamp < cutoff) return false;
      if (phone && e.phoneNumber && e.phoneNumber !== phone) return false;
      if (chatFilter !== "all" && e.chatType !== chatFilter) return false;
      if (featureFilter !== "all" && e.category !== featureFilter) return false;
      return true;
    });

    const commandEvents = events.filter((e) => e.type === "command");
    const vaultEvents = events.filter((e) => e.type === "deleted" || e.type === "viewonce");
    const pfpEvents = events.filter((e) => e.type === "pfp");

    // Chat source distribution (real counts only)
    const chatCounts = { group: 0, dm: 0, self: 0 };
    for (const e of events) {
      if (e.chatType === "group") chatCounts.group++;
      else if (e.chatType === "self") chatCounts.self++;
      else chatCounts.dm++;
    }
    const totalEvents = events.length;

    // Feature / media mix (real counts only)
    const mixCounts = { media: 0, privacy: 0, ai: 0, other: 0 };
    for (const e of events) {
      mixCounts[e.category] = (mixCounts[e.category] || 0) + 1;
    }

    // Per-command breakdown inside the filtered window
    const commandBreakdown: Record<string, number> = {};
    for (const e of commandEvents) {
      if (e.command) {
        commandBreakdown[e.command] = (commandBreakdown[e.command] || 0) + 1;
      }
    }

    // Real time-bucketed series (7 buckets across the selected window)
    const bucketCount = 7;
    const bucketSize = windowMs / bucketCount;
    const labels: string[] = [];
    const commandSeries = new Array<number>(bucketCount).fill(0);
    const vaultSeries = new Array<number>(bucketCount).fill(0);

    for (let i = 0; i < bucketCount; i++) {
      const bucketEnd = cutoff + (i + 1) * bucketSize;
      const d = new Date(bucketEnd);
      labels.push(
        range === "24h"
          ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
          : d.toLocaleDateString([], { month: "short", day: "numeric" })
      );
    }

    for (const e of events) {
      const idx = Math.min(
        bucketCount - 1,
        Math.max(0, Math.floor((e.timestamp - cutoff) / bucketSize))
      );
      if (e.type === "command") commandSeries[idx]++;
      else if (e.type === "deleted" || e.type === "viewonce") vaultSeries[idx]++;
    }

    // Real totals for filtered number or all numbers
    const allNumbers = Object.values(this.db.numbers);
    const totalDeletedStored = phone
      ? (this.db.deletedMessages[phone] || []).length
      : Object.values(this.db.deletedMessages).reduce((a, b) => a + b.length, 0);
    const totalViewOnceStored = phone
      ? (this.db.savedViewOnce?.[phone] || []).length
      : Object.values(this.db.savedViewOnce || {}).reduce((a, b) => a + b.length, 0);
    const totalPfpsStored = phone
      ? (this.db.savedPfps[phone] || []).length
      : Object.values(this.db.savedPfps).reduce((a, b) => a + b.length, 0);

    return {
      hasData: totalEvents > 0,
      totalEvents,
      totalCommands: commandEvents.length,
      linkedNumbersCount: phone ? (this.db.numbers[phone] ? 1 : 0) : allNumbers.length,
      totalDeletedVaulted: totalDeletedStored,
      totalSavedViewOnce: totalViewOnceStored,
      totalSavedPfps: totalPfpsStored,
      vaultEventsInWindow: vaultEvents.length,
      pfpEventsInWindow: pfpEvents.length,
      chatSources: {
        ...chatCounts,
        groupPct: totalEvents ? Math.round((chatCounts.group / totalEvents) * 100) : 0,
        dmPct: totalEvents ? Math.round((chatCounts.dm / totalEvents) * 100) : 0,
        selfPct: totalEvents ? Math.round((chatCounts.self / totalEvents) * 100) : 0,
      },
      mediaMix: {
        ...mixCounts,
        mediaPct: totalEvents ? Math.round((mixCounts.media / totalEvents) * 100) : 0,
        privacyPct: totalEvents ? Math.round((mixCounts.privacy / totalEvents) * 100) : 0,
        aiPct: totalEvents ? Math.round((mixCounts.ai / totalEvents) * 100) : 0,
      },
      commandBreakdown,
      timeline: {
        labels,
        commands: commandSeries,
        vaults: vaultSeries,
      },
    };
  }

  /**
   * Aggregate platform statistics for Admin Panel
   */
  public static getAdminStats() {
    this.init();
    let totalDeleted = 0;
    for (const list of Object.values(this.db.deletedMessages)) {
      totalDeleted += list.length;
    }

    let totalViewOnce = 0;
    for (const list of Object.values(this.db.savedViewOnce || {})) {
      totalViewOnce += list.length;
    }

    let totalPfps = 0;
    for (const list of Object.values(this.db.savedPfps)) {
      totalPfps += list.length;
    }

    const totalUsers = Object.keys(this.db.users).length;
    const totalNumbers = Object.keys(this.db.numbers).length;

    return {
      totalUsers,
      totalNumbers,
      totalDeletedMessages: totalDeleted,
      totalSavedViewOnce: totalViewOnce,
      totalSavedPfps: totalPfps,
      totalCommandsExecuted: this.db.stats.commandsExecuted,
      commandBreakdown: this.db.stats.commandBreakdown,
      firebaseMode: this.isCloudSynced() ? "firebase-cloud" : "local-json",
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }
}
