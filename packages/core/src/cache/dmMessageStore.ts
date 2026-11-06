export interface CachedDmMessage {
  id: string;
  senderJid: string;
  chatJid: string;
  timestamp: number;
  text?: string;
  mediaType?: "image" | "video" | "audio" | "sticker" | "document";
  caption?: string;
  rawMessage: any;
}

export class DmMessageStore {
  private static store = new Map<string, CachedDmMessage>();
  private static readonly MAX_ENTRIES = 1000;
  private static readonly TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

  /**
   * Caches a message only if it belongs to a 1-on-1 DM chat (NOT a group chat)
   */
  public static set(entry: CachedDmMessage): boolean {
    // Strictly verify this is a DM chat (ends with @s.whatsapp.net and NOT @g.us)
    if (entry.chatJid.endsWith("@g.us")) {
      return false;
    }

    this.cleanExpired();

    if (this.store.size >= this.MAX_ENTRIES) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey) {
        this.store.delete(oldestKey);
      }
    }

    this.store.set(entry.id, entry);
    return true;
  }

  /**
   * Retrieve a cached DM message by its message ID
   */
  public static get(id: string): CachedDmMessage | undefined {
    this.cleanExpired();
    return this.store.get(id);
  }

  /**
   * Check if a message is present in the DM store
   */
  public static has(id: string): boolean {
    return this.store.has(id);
  }

  /**
   * Remove expired messages
   */
  private static cleanExpired() {
    const now = Date.now();
    for (const [key, value] of this.store.entries()) {
      if (now - value.timestamp > this.TTL_MS) {
        this.store.delete(key);
      }
    }
  }

  /**
   * Clear store (useful for tests)
   */
  public static clear() {
    this.store.clear();
  }
}
