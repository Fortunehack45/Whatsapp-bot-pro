import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const isServerless =
  process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME;

export class AntiSpamEngine {
  private static processedMessageIds = new Map<string, number>();
  private static userCommandTimestamps = new Map<string, number[]>();
  private static readonly DEDUP_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours persistent dedup
  private static readonly MAX_ENTRIES = 5000;
  private static readonly MAX_AGE_MS = 120_000; // 2 minutes max age
  private static readonly CLOCK_SKEW_GRACE_MS = 5_000; // 5s tolerance for WhatsApp server clock skew
  private static readonly RATE_LIMIT_WINDOW_MS = 10_000; // 10 seconds
  private static readonly RATE_LIMIT_MAX_COMMANDS = 6; // Max 6 commands per 10s per chat

  private static readonly STORE_PATH = isServerless
    ? path.join(os.tmpdir(), "omni_bot_auth", "processed_messages.json")
    : path.resolve(process.cwd(), "auth/processed_messages.json");

  // Timestamp when this bot process started — any command sent before boot is ignored on reconnect
  private static bootTimeMs = Date.now();
  private static initialized = false;

  private static init() {
    if (this.initialized) return;
    this.initialized = true;
    try {
      const dir = path.dirname(this.STORE_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      if (fs.existsSync(this.STORE_PATH)) {
        const raw = JSON.parse(fs.readFileSync(this.STORE_PATH, "utf8"));
        const now = Date.now();
        if (raw && typeof raw === "object") {
          for (const [id, ts] of Object.entries(raw)) {
            if (typeof ts === "number" && now - ts < this.DEDUP_TTL_MS) {
              this.processedMessageIds.set(id, ts);
            }
          }
        }
      }
    } catch (_) {}
  }

  private static persist() {
    try {
      const dir = path.dirname(this.STORE_PATH);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const obj: Record<string, number> = {};
      for (const [id, ts] of this.processedMessageIds.entries()) {
        obj[id] = ts;
      }
      fs.writeFileSync(this.STORE_PATH, JSON.stringify(obj));
    } catch (_) {}
  }

  /**
   * Check if a message was already processed (even across restarts!) or predates bot startup
   */
  public static shouldProcessMessage(
    messageId: string,
    timestampSeconds?: number,
    options?: { enforceBootCutoff?: boolean }
  ): boolean {
    if (!messageId) return false;
    this.init();

    const now = Date.now();

    // 1. Clean expired deduplication entries periodically
    if (this.processedMessageIds.size > this.MAX_ENTRIES) {
      for (const [id, time] of this.processedMessageIds.entries()) {
        if (now - time > this.DEDUP_TTL_MS) {
          this.processedMessageIds.delete(id);
        }
      }
      // Trim oldest if still over cap
      while (this.processedMessageIds.size > this.MAX_ENTRIES) {
        const oldest = this.processedMessageIds.keys().next().value;
        if (oldest) this.processedMessageIds.delete(oldest);
        else break;
      }
    }

    // 2. Reject duplicate message IDs (persisted across server restarts!)
    if (this.processedMessageIds.has(messageId)) {
      return false;
    }

    // 3. Reject messages sent before this server booted OR older than MAX_AGE_MS
    if (timestampSeconds === 0) {
      return false;
    }
    if (timestampSeconds) {
      const msgTimeMs = timestampSeconds * 1000;
      if (now - msgTimeMs > this.MAX_AGE_MS) {
        return false;
      }
      if (
        options?.enforceBootCutoff !== false &&
        msgTimeMs < this.bootTimeMs - this.CLOCK_SKEW_GRACE_MS
      ) {
        return false;
      }
    }

    this.processedMessageIds.set(messageId, now);
    this.persist();
    return true;
  }

  /**
   * Update the boot cutoff timestamp (e.g. when WhatsApp socket connects)
   */
  public static setBootTime(ms = Date.now()) {
    this.bootTimeMs = ms;
  }

  /**
   * Mark a message ID as processed without executing (persists to disk)
   */
  public static markProcessed(messageId: string) {
    if (!messageId) return;
    this.init();
    if (!this.processedMessageIds.has(messageId)) {
      this.processedMessageIds.set(messageId, Date.now());
      this.persist();
    }
  }

  /**
   * Rate-limiting check to prevent command flooding
   */
  public static checkRateLimit(senderOrChatJid: string): {
    allowed: boolean;
    retryAfterSeconds: number;
  } {
    const now = Date.now();
    const timestamps = this.userCommandTimestamps.get(senderOrChatJid) || [];

    const recent = timestamps.filter((t) => now - t < this.RATE_LIMIT_WINDOW_MS);

    if (recent.length >= this.RATE_LIMIT_MAX_COMMANDS) {
      const oldest = recent[0];
      const waitSeconds = Math.ceil((this.RATE_LIMIT_WINDOW_MS - (now - oldest)) / 1000);
      return { allowed: false, retryAfterSeconds: Math.max(1, waitSeconds) };
    }

    recent.push(now);
    this.userCommandTimestamps.set(senderOrChatJid, recent);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  /**
   * Reset caches (useful for testing)
   */
  public static reset(customBootTimeMs?: number) {
    this.processedMessageIds.clear();
    this.userCommandTimestamps.clear();
    this.bootTimeMs = customBootTimeMs ?? Date.now();
    this.initialized = true;
  }

  /**
   * Force reload from disk (useful for verifying persistence across restarts in tests)
   */
  public static reloadFromDisk(customBootTimeMs?: number) {
    this.processedMessageIds.clear();
    this.initialized = false;
    if (customBootTimeMs !== undefined) {
      this.bootTimeMs = customBootTimeMs;
    }
    this.init();
  }
}
