import axios from "axios";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface ApkItem {
  name: string;
  packageName: string;
  version: string;
  sizeBytes: number;
  sizeFormatted: string;
  icon: string;
  downloadUrl: string;
}

export class AppDownloader {
  private static readonly APTOIDE_SEARCH_API =
    "http://ws75.aptoide.com/api/7/apps/search";
  private static readonly TEMP_DIR = path.join(os.tmpdir(), "omni_bot_apks");

  public static ensureTempDir() {
    if (!fs.existsSync(this.TEMP_DIR)) {
      fs.mkdirSync(this.TEMP_DIR, { recursive: true });
    }
  }

  /**
   * Search for Android apps and get direct APK download links
   */
  public static async searchApps(query: string, limit = 5): Promise<ApkItem[]> {
    try {
      const response = await axios.get(this.APTOIDE_SEARCH_API, {
        params: {
          query,
          limit,
        },
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Linux; Android 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
        },
        timeout: 10000,
      });

      const list = response.data?.datalist?.list || [];
      const apps: ApkItem[] = [];

      for (const item of list) {
        const file = item.file || {};
        const sizeBytes = file.filesize || item.size || 0;
        const sizeMb = (sizeBytes / (1024 * 1024)).toFixed(1);

        if (file.path) {
          apps.push({
            name: item.name || "Unknown App",
            packageName: item.package || "",
            version: file.vername || "Latest",
            sizeBytes,
            sizeFormatted: `${sizeMb} MB`,
            icon: item.icon || "",
            downloadUrl: file.path,
          });
        }
      }

      return apps;
    } catch (error: any) {
      console.error("[AppDownloader] searchApps failed:", error.message);
      return [];
    }
  }

  /**
   * Download the APK binary to a local temp file if under size limit
   */
  public static async downloadApk(
    apkUrl: string,
    appName: string,
    maxSizeMb = 100
  ): Promise<{ filePath: string; fileSize: number }> {
    this.ensureTempDir();
    const sanitized = appName.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dest = path.join(this.TEMP_DIR, `${sanitized}_${Date.now()}.apk`);

    const response = await axios({
      method: "GET",
      url: apkUrl,
      responseType: "stream",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)",
      },
      timeout: 60000,
    });

    const contentLength = parseInt(
      String(response.headers["content-length"] || "0"),
      10
    );
    if (contentLength > maxSizeMb * 1024 * 1024) {
      throw new Error(
        `APK file size exceeds limit of ${maxSizeMb}MB (Size: ${(
          contentLength /
          (1024 * 1024)
        ).toFixed(1)}MB)`
      );
    }

    const writer = fs.createWriteStream(dest);
    response.data.pipe(writer);

    return new Promise((resolve, reject) => {
      writer.on("finish", () => {
        const stats = fs.statSync(dest);
        resolve({ filePath: dest, fileSize: stats.size });
      });
      writer.on("error", (err) => {
        try {
          fs.unlinkSync(dest);
        } catch (_) {}
        reject(err);
      });
    });
  }
}
