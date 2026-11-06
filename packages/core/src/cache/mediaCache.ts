import fs from "node:fs";
import path from "node:path";

export interface CachedViewOnce {
  id: string;
  senderJid: string;
  fromChatJid: string;
  timestamp: number;
  messagePayload: any; // Raw proto.IMessage containing viewOnce
  mediaType: "image" | "video";
  caption?: string;
  mediaBuffer?: Buffer;
}

export class MediaCache {
  private static viewOnceStore = new Map<string, CachedViewOnce>();
  private static readonly MAX_ENTRIES = 500;
  private static readonly TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  private static readonly CACHE_DIR = path.resolve(process.cwd(), "auth/view_once_media");
  private static initialized = false;

  private static init() {
    if (this.initialized) return;
    this.initialized = true;
    try {
      if (!fs.existsSync(this.CACHE_DIR)) {
        fs.mkdirSync(this.CACHE_DIR, { recursive: true });
      }
    } catch (_) {}
  }

  /**
   * Save a View-Once message to cache
   */
  public static setViewOnce(entry: CachedViewOnce) {
    this.init();
    this.cleanExpired();

    if (this.viewOnceStore.size >= this.MAX_ENTRIES) {
      const firstKey = this.viewOnceStore.keys().next().value;
      if (firstKey) {
        this.viewOnceStore.delete(firstKey);
      }
    }

    // Persist media buffer to disk if present
    if (entry.mediaBuffer && entry.mediaBuffer.length > 0) {
      try {
        const filePath = path.join(this.CACHE_DIR, `${entry.id}.bin`);
        fs.writeFileSync(filePath, entry.mediaBuffer);
      } catch (_) {}
    }

    this.viewOnceStore.set(entry.id, entry);
  }

  /**
   * Retrieve a View-Once message by its message ID
   */
  public static getViewOnce(id: string): CachedViewOnce | undefined {
    this.init();
    this.cleanExpired();
    const entry = this.viewOnceStore.get(id);
    if (!entry) return undefined;

    // Load media buffer from disk if not in memory
    if (!entry.mediaBuffer) {
      try {
        const filePath = path.join(this.CACHE_DIR, `${id}.bin`);
        if (fs.existsSync(filePath)) {
          entry.mediaBuffer = fs.readFileSync(filePath);
        }
      } catch (_) {}
    }

    return entry;
  }

  /**
   * Check if a message is in the View-Once cache
   */
  public static hasViewOnce(id: string): boolean {
    return this.viewOnceStore.has(id);
  }

  /**
   * Clean expired entries
   */
  private static cleanExpired() {
    const now = Date.now();
    for (const [key, value] of this.viewOnceStore.entries()) {
      if (now - value.timestamp > this.TTL_MS) {
        this.viewOnceStore.delete(key);
        try {
          const filePath = path.join(this.CACHE_DIR, `${key}.bin`);
          if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
          }
        } catch (_) {}
      }
    }
  }
}
