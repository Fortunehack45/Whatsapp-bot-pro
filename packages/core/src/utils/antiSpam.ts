export class AntiSpamEngine {
  private static processedMessageIds = new Map<string, number>();
  private static userCommandTimestamps = new Map<string, number[]>();
  private static readonly DEDUP_TTL_MS = 60_000; // 60 seconds
  private static readonly MAX_AGE_MS = 120_000; // 2 minutes (rejects old offline backlog)
  private static readonly RATE_LIMIT_WINDOW_MS = 10_000; // 10 seconds
  private static readonly RATE_LIMIT_MAX_COMMANDS = 6; // Max 6 commands per 10s per chat

  /**
   * Check if a message was already processed or is an old backlog replay
   */
  public static shouldProcessMessage(messageId: string, timestampSeconds?: number): boolean {
    if (!messageId) return false;

    const now = Date.now();

    // 1. Clean expired deduplication entries periodically
    if (this.processedMessageIds.size > 2000) {
      for (const [id, time] of this.processedMessageIds.entries()) {
        if (now - time > this.DEDUP_TTL_MS) {
          this.processedMessageIds.delete(id);
        }
      }
    }

    // 2. Reject duplicate message IDs
    if (this.processedMessageIds.has(messageId)) {
      return false;
    }

    // 3. Reject old offline messages from before bot restart (prevents spam barrage on reconnect)
    if (timestampSeconds) {
      const msgTimeMs = timestampSeconds * 1000;
      if (now - msgTimeMs > this.MAX_AGE_MS) {
        return false;
      }
    }

    this.processedMessageIds.set(messageId, now);
    return true;
  }

  /**
   * Rate-limiting check to prevent command flooding
   */
  public static checkRateLimit(senderOrChatJid: string): { allowed: boolean; retryAfterSeconds: number } {
    const now = Date.now();
    const timestamps = this.userCommandTimestamps.get(senderOrChatJid) || [];

    // Filter timestamps within the current sliding window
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
  public static reset() {
    this.processedMessageIds.clear();
    this.userCommandTimestamps.clear();
  }
}
