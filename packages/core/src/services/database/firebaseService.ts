import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import axios from "axios";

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

interface BotDatabaseSchema {
  users: Record<string, UserRecord>;
  numbers: Record<string, LinkedNumberRecord>;
  deletedMessages: Record<string, DeletedMessageRecord[]>;
  savedPfps: Record<string, SavedPfpRecord[]>;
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
  private static readonly isServerless =
    process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME;
  private static readonly LOCAL_DB_PATH = FirebaseBotService.isServerless
    ? path.join(os.tmpdir(), "omni_bot_auth", "firebase_local_db.json")
    : path.resolve(process.cwd(), "auth/firebase_local_db.json");

  private static db: BotDatabaseSchema = {
    users: {},
    numbers: {},
    deletedMessages: {},
    savedPfps: {},
    stats: { commandsExecuted: 0, commandBreakdown: {}, lastReset: Date.now() },
  };

  private static initialized = false;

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
          savedPfps: parsed.savedPfps || {},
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

    // Background hydrate from Firebase Realtime Database if configured
    if (this.isCloudSynced()) {
      this.pullFromCloud().catch(() => {});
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
      if (res.data && typeof res.data === "object") {
        this.db = {
          users: { ...this.db.users, ...(res.data.users || {}) },
          numbers: { ...this.db.numbers, ...(res.data.numbers || {}) },
          deletedMessages: { ...this.db.deletedMessages, ...(res.data.deletedMessages || {}) },
          savedPfps: { ...this.db.savedPfps, ...(res.data.savedPfps || {}) },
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
      this.pushToCloud().catch(() => {});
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

  /**
   * Increment command execution counter for analytics
   */
  public static incrementCommandCount(command?: string) {
    this.init();
    this.db.stats.commandsExecuted++;
    if (command) {
      const cmd = command.toLowerCase();
      this.db.stats.commandBreakdown[cmd] = (this.db.stats.commandBreakdown[cmd] || 0) + 1;
    }
    this.persist();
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
      totalSavedPfps: totalPfps,
      totalCommandsExecuted: this.db.stats.commandsExecuted,
      commandBreakdown: this.db.stats.commandBreakdown,
      firebaseMode: this.isCloudSynced() ? "firebase-cloud" : "local-json",
      uptimeSeconds: Math.floor(process.uptime()),
    };
  }
}
