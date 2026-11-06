import os from "node:os";

export interface SystemStats {
  uptimeFormatted: string;
  uptimeSeconds: number;
  memoryUsageMb: {
    heapUsed: number;
    heapTotal: number;
    rss: number;
    formatted: string;
  };
  nodeVersion: string;
  platform: string;
  cpuModel: string;
}

export class SystemInfo {
  /**
   * Formats seconds into human-readable duration (e.g. "2d 4h 15m 30s")
   */
  public static formatUptime(uptimeSeconds = process.uptime()): string {
    const totalSeconds = Math.floor(uptimeSeconds);
    const days = Math.floor(totalSeconds / 86400);
    const hours = Math.floor((totalSeconds % 86400) / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;

    const parts: string[] = [];
    if (days > 0) parts.push(`${days}d`);
    if (hours > 0 || days > 0) parts.push(`${hours}h`);
    if (minutes > 0 || hours > 0 || days > 0) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);

    return parts.join(" ");
  }

  /**
   * Returns current RAM memory usage in Megabytes
   */
  public static getMemoryUsage(): {
    heapUsed: number;
    heapTotal: number;
    rss: number;
    formatted: string;
  } {
    const mem = process.memoryUsage();
    const heapUsed = Math.round((mem.heapUsed / 1024 / 1024) * 10) / 10;
    const heapTotal = Math.round((mem.heapTotal / 1024 / 1024) * 10) / 10;
    const rss = Math.round((mem.rss / 1024 / 1024) * 10) / 10;

    return {
      heapUsed,
      heapTotal,
      rss,
      formatted: `${heapUsed} MB / ${rss} MB RSS`,
    };
  }

  /**
   * Returns a snapshot of system health and metrics
   */
  public static getStats(): SystemStats {
    const cpus = os.cpus();
    const cpuModel = cpus.length > 0 ? cpus[0].model : "Standard CPU";

    return {
      uptimeFormatted: this.formatUptime(),
      uptimeSeconds: Math.floor(process.uptime()),
      memoryUsageMb: this.getMemoryUsage(),
      nodeVersion: process.version,
      platform: `${os.type()} ${os.release()} (${os.arch()})`,
      cpuModel,
    };
  }
}
