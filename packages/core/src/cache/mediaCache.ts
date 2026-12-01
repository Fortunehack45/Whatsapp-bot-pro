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

/**
 * Buffer/Uint8Array-safe JSON replacer & reviver so cryptographic mediaKey / fileSha256
 * survive disk persistence intact instead of turning into plain numeric-key objects.
 */
function bufferJsonReplacer(_key: string, value: any): any {
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return { __omniBuf: true, data: Buffer.from(value).toString("base64") };
  }
  if (value && typeof value === "object" && value.type === "Buffer" && Array.isArray(value.data)) {
    return { __omniBuf: true, data: Buffer.from(value.data).toString("base64") };
  }
  return value;
}

function bufferJsonReviver(_key: string, value: any): any {
  if (value && typeof value === "object") {
    if (value.__omniBuf === true && typeof value.data === "string") {
      return Buffer.from(value.data, "base64");
    }
    if (value.type === "Buffer" && Array.isArray(value.data)) {
      return Buffer.from(value.data);
    }
  }
  return value;
}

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
        const files = fs.readdirSync(this.CACHE_DIR);
        const now = Date.now();
        for (const file of files) {
          if (file.endsWith(".json")) {
            try {
              const content = fs.readFileSync(path.join(this.CACHE_DIR, file), "utf8");
              const meta = JSON.parse(content, bufferJsonReviver) as CachedViewOnce;
              if (now - meta.timestamp < this.TTL_MS) {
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
   * Save a View-Once message metadata and optional buffer to cache and disk.
   * Never downgrades an existing entry that already holds a decrypted mediaBuffer.
   */
  public static setViewOnce(entry: CachedViewOnce) {
    this.init();
    this.cleanExpired();

    const existing = this.viewOnceStore.get(entry.id);
    const mergedEntry: CachedViewOnce = existing?.mediaBuffer && !entry.mediaBuffer
      ? { ...entry, mediaBuffer: existing.mediaBuffer }
      : { ...entry };

    if (this.viewOnceStore.size >= this.MAX_ENTRIES && !existing) {
      const firstKey = this.viewOnceStore.keys().next().value;
      if (firstKey) {
        this.viewOnceStore.delete(firstKey);
      }
    }

    // Persist metadata (without memory buffer) to disk using Buffer-safe JSON
    try {
      const metaPath = path.join(this.CACHE_DIR, `${mergedEntry.id}.json`);
      const { mediaBuffer, ...meta } = mergedEntry;
      fs.writeFileSync(metaPath, JSON.stringify(meta, bufferJsonReplacer, 2));
    } catch (_) {}

    // Persist media buffer to disk if present
    if (mergedEntry.mediaBuffer && mergedEntry.mediaBuffer.length > 0) {
      try {
        const filePath = path.join(this.CACHE_DIR, `${mergedEntry.id}.bin`);
        fs.writeFileSync(filePath, mergedEntry.mediaBuffer);
      } catch (_) {}
    }

    this.viewOnceStore.set(mergedEntry.id, mergedEntry);
  }

  /**
   * Persist a downloaded buffer to cache and disk
   */
  public static saveBuffer(id: string, buf: Buffer) {
    this.init();
    const entry = this.viewOnceStore.get(id);
    if (entry) {
      this.viewOnceStore.set(id, { ...entry, mediaBuffer: buf });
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
          entry = JSON.parse(content, bufferJsonReviver) as CachedViewOnce;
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
          entry = { ...entry, mediaBuffer: fs.readFileSync(filePath) };
          this.viewOnceStore.set(id, entry);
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
   * Remove a specific entry (e.g. broken empty stub) from cache and disk
   */
  public static deleteViewOnce(id: string) {
    this.init();
    this.viewOnceStore.delete(id);
    try {
      const jsonPath = path.join(this.CACHE_DIR, `${id}.json`);
      if (fs.existsSync(jsonPath)) fs.unlinkSync(jsonPath);
      const binPath = path.join(this.CACHE_DIR, `${id}.bin`);
      if (fs.existsSync(binPath)) fs.unlinkSync(binPath);
    } catch (_) {}
  }

  /**
   * Reset in-memory map (useful for tests to verify disk reload)
   */
  public static clearMemoryForTest() {
    this.viewOnceStore.clear();
    this.initialized = false;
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
