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

  /**
   * Save a View-Once message to cache
   */
  public static setViewOnce(entry: CachedViewOnce) {
    this.cleanExpired();

    if (this.viewOnceStore.size >= this.MAX_ENTRIES) {
      // Remove oldest
      const firstKey = this.viewOnceStore.keys().next().value;
      if (firstKey) {
        this.viewOnceStore.delete(firstKey);
      }
    }

    this.viewOnceStore.set(entry.id, entry);
  }

  /**
   * Retrieve a View-Once message by its message ID
   */
  public static getViewOnce(id: string): CachedViewOnce | undefined {
    this.cleanExpired();
    return this.viewOnceStore.get(id);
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
      }
    }
  }
}
