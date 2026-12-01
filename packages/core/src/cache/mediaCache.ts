import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface CachedViewOnce {
  id: string;
  senderJid: string;
  fromChatJid: string;
  timestamp: number;
  messagePayload: any; // Raw proto.IMessage containing viewOnce
  mediaType: "image" | "video" | "audio";
  caption?: string;
  mediaBuffer?: Buffer;
}

const isServerless = process.env.VERCEL === "1" || !!process.env.AWS_LAMBDA_FUNCTION_NAME;

export class MediaCache {
  private static viewOnceStore = new Map<string, CachedViewOnce>();
  private static readonly MAX_ENTRIES = 500;
  private static readonly TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
  private static readonly CACHE_DIR = isServerless
    ? path.join(os.tmpdir(), "omni_bot_auth", "view_once_media")
    : path.resolve(process.cwd(), "auth/view_once_media");
  private static initialized = false;

  private static init() {
    if (this.initialized) return;
    this.initialized = true;
    try {
      if (!fs.existsSync(this.CACHE_DIR)) {
        fs.mkdirSync(this.CACHE_DIR, { recursive: true });
      } else {
        // Load persisted view-once metadata into store on startup
        const files = fs.readdirSync(this.CACHE_DIR);
        const now = Date.now();
        for (const file of files) {
          if (file.endsWith(".json")) {
            try {
              const content = fs.readFileSync(path.join(this.CACHE_DIR, file), "utf8");
              const meta = JSON.parse(content) as CachedViewOnce;
              if (now - meta.timestamp < this.TTL_MS) {
                // If binary buffer exists on disk, load it
                const binPath = path.join(this.CACHE_DIR, `${meta.id}.bin`);
                if (fs.existsSync(binPath)) {
                  meta.mediaBuffer = fs.readFileSync(binPath);
                }
                this.viewOnceStore.set(meta.id, meta);
              } else {
                fs.unlinkSync(path.join(this.CACHE_DIR, file));
                const binPath = path.join(this.CACHE_DIR, `${meta.id}.bin`);
                if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
              }
            } catch (_) {}
          }
        }
      }
    } catch (_) {}
  }

  /**
   * Save a View-Once message metadata and optional buffer to cache and disk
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

    // Persist metadata (without memory buffer) to disk
    try {
      const metaPath = path.join(this.CACHE_DIR, `${entry.id}.json`);
      const { mediaBuffer, ...meta } = entry;
      fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
    } catch (_) {}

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
   * Persist a downloaded buffer to cache and disk
   */
  public static saveBuffer(id: string, buf: Buffer) {
    this.init();
    const entry = this.viewOnceStore.get(id);
    if (entry) {
      entry.mediaBuffer = buf;
    }
    try {
      const filePath = path.join(this.CACHE_DIR, `${id}.bin`);
      fs.writeFileSync(filePath, buf);
    } catch (_) {}
  }

  /**
   * Retrieve a View-Once message by its message ID
   */
  public static getViewOnce(id: string): CachedViewOnce | undefined {
    this.init();
    this.cleanExpired();
    let entry = this.viewOnceStore.get(id);

    // If not in memory, try loading from disk
    if (!entry) {
      try {
        const metaPath = path.join(this.CACHE_DIR, `${id}.json`);
        if (fs.existsSync(metaPath)) {
          const content = fs.readFileSync(metaPath, "utf8");
          entry = JSON.parse(content) as CachedViewOnce;
          this.viewOnceStore.set(id, entry);
        }
      } catch (_) {}
    }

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
    this.init();
    return this.viewOnceStore.has(id) || fs.existsSync(path.join(this.CACHE_DIR, `${id}.json`));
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
          const jsonPath = path.join(this.CACHE_DIR, `${key}.json`);
          if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
          const binPath = path.join(this.CACHE_DIR, `${key}.bin`);
          if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
        } catch (_) {}
      }
    }
  }
}
