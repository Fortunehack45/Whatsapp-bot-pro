import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";

const execFileAsync = promisify(execFile);
const ffmpegBinary: string | null = (typeof ffmpegPath === "string" ? ffmpegPath : (ffmpegPath as any)?.default || null);

export interface MediaDownloadResult {
  title: string;
  uploader?: string;
  duration?: number;
  thumbnail?: string;
  filePath: string;
  fileSize: number;
  mimeType: string;
  isAudio: boolean;
}

export class SocialDownloader {
  private static readonly TEMP_DIR = path.join(os.tmpdir(), "omni_bot_downloads");

  public static ensureTempDir() {
    if (!fs.existsSync(this.TEMP_DIR)) {
      fs.mkdirSync(this.TEMP_DIR, { recursive: true });
    }
  }

  /**
   * Get metadata info for a media URL or query
   */
  public static async getInfo(urlOrQuery: string): Promise<any> {
    try {
      const args = ["--dump-json", "--no-warnings", "--no-playlist"];
      if (ffmpegBinary) {
        args.push("--ffmpeg-location", ffmpegBinary);
      }
      args.push("--extractor-args", "youtube:player_client=android,web");
      args.push(urlOrQuery);

      const { stdout } = await execFileAsync("yt-dlp", args, { timeout: 30000 });
      return JSON.parse(stdout);
    } catch (error: any) {
      console.error("[SocialDownloader] getInfo error:", error.message);
      throw new Error(`Failed to fetch media metadata: ${error.message}`);
    }
  }

  /**
   * Download video from YouTube, TikTok, Instagram, Facebook, X (Twitter)
   * Automatically transcodes to WhatsApp-compatible H.264/AAC with +faststart
   */
  public static async downloadVideo(
    urlOrQuery: string,
    maxSizeMb = 100
  ): Promise<MediaDownloadResult> {
    this.ensureTempDir();
    const timestamp = Date.now();
    const outputTemplate = path.join(this.TEMP_DIR, `vid_${timestamp}.%(ext)s`);

    const isUrl = /^https?:\/\//i.test(urlOrQuery.trim());
    const target = isUrl ? urlOrQuery.trim() : `ytsearch1:${urlOrQuery.trim()}`;

    try {
      // Fetch metadata first (non-blocking if it fails)
      const info = await this.getInfo(target).catch(() => ({}));
      const title = info.title || (isUrl ? "Video" : urlOrQuery);
      const uploader = info.uploader || info.channel || "";
      const duration = info.duration || 0;
      const thumbnail = info.thumbnail || "";

      // Arguments for yt-dlp
      const args = [
        "--no-warnings",
        "--no-playlist",
      ];

      if (ffmpegBinary) {
        args.push("--ffmpeg-location", ffmpegBinary);
      }
      args.push("--extractor-args", "youtube:player_client=android,web");

      args.push(
        "-f",
        "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo+bestaudio/best",
        "--merge-output-format",
        "mp4",
        "-o",
        outputTemplate,
        target
      );

      await execFileAsync("yt-dlp", args, { timeout: 120000 });

      // Find the created file
      const expectedFile = path.join(this.TEMP_DIR, `vid_${timestamp}.mp4`);
      let actualFile = expectedFile;

      if (!fs.existsSync(actualFile)) {
        // Find by prefix
        const files = fs.readdirSync(this.TEMP_DIR);
        const match = files.find((f) => f.startsWith(`vid_${timestamp}`));
        if (!match) {
          throw new Error("Downloaded video file not found on disk");
        }
        actualFile = path.join(this.TEMP_DIR, match);
      }

      let stats = fs.statSync(actualFile);
      let sizeMb = stats.size / (1024 * 1024);

      if (sizeMb > maxSizeMb) {
        fs.unlinkSync(actualFile);
        throw new Error(
          `Video is too large (${sizeMb.toFixed(1)}MB). Limit is ${maxSizeMb}MB.`
        );
      }

      // WhatsApp mobile compatibility transcode (H.264 AVC + yuv420p + AAC + faststart)
      if (ffmpegBinary) {
        const compatibleFile = path.join(this.TEMP_DIR, `wa_${timestamp}.mp4`);
        try {
          await execFileAsync(
            ffmpegBinary,
            [
              "-y",
              "-i",
              actualFile,
              "-c:v",
              "libx264",
              "-preset",
              "ultrafast",
              "-crf",
              "24",
              "-pix_fmt",
              "yuv420p",
              "-c:a",
              "aac",
              "-b:a",
              "128k",
              "-movflags",
              "+faststart",
              compatibleFile,
            ],
            { timeout: 120000 }
          );

          if (fs.existsSync(compatibleFile) && fs.statSync(compatibleFile).size > 0) {
            try {
              fs.unlinkSync(actualFile);
            } catch (_) {}
            actualFile = compatibleFile;
            stats = fs.statSync(actualFile);
          }
        } catch (transcodeErr: any) {
          console.warn("[SocialDownloader] Video transcoding warning:", transcodeErr.message);
        }
      }

      return {
        title,
        uploader,
        duration,
        thumbnail,
        filePath: actualFile,
        fileSize: stats.size,
        mimeType: "video/mp4",
        isAudio: false,
      };
    } catch (error: any) {
      console.error("[SocialDownloader] downloadVideo error:", error.message);
      throw error;
    }
  }

  /**
   * Download audio from YouTube / SoundCloud / etc.
   */
  public static async downloadAudio(
    urlOrQuery: string,
    maxSizeMb = 50
  ): Promise<MediaDownloadResult> {
    this.ensureTempDir();
    const timestamp = Date.now();
    const outputTemplate = path.join(this.TEMP_DIR, `aud_${timestamp}.%(ext)s`);

    const isUrl = /^https?:\/\//i.test(urlOrQuery.trim());
    const target = isUrl ? urlOrQuery.trim() : `ytsearch1:${urlOrQuery.trim()}`;

    try {
      const info = await this.getInfo(target).catch(() => ({}));
      const title = info.title || (isUrl ? "Audio" : urlOrQuery);
      const uploader = info.uploader || info.artist || info.channel || "";
      const duration = info.duration || 0;
      const thumbnail = info.thumbnail || "";

      const args = [
        "--no-warnings",
        "--no-playlist",
      ];

      if (ffmpegBinary) {
        args.push("--ffmpeg-location", ffmpegBinary);
      }
      args.push("--extractor-args", "youtube:player_client=android,web");

      args.push(
        "-x",
        "--audio-format",
        "mp3",
        "--audio-quality",
        "0",
        "-o",
        outputTemplate,
        target
      );

      await execFileAsync("yt-dlp", args, { timeout: 120000 });

      const expectedFile = path.join(this.TEMP_DIR, `aud_${timestamp}.mp3`);
      let actualFile = expectedFile;

      if (!fs.existsSync(actualFile)) {
        const files = fs.readdirSync(this.TEMP_DIR);
        const match = files.find((f) => f.startsWith(`aud_${timestamp}`));
        if (!match) {
          throw new Error("Downloaded audio file not found on disk");
        }
        actualFile = path.join(this.TEMP_DIR, match);
      }

      const stats = fs.statSync(actualFile);
      const sizeMb = stats.size / (1024 * 1024);

      if (sizeMb > maxSizeMb) {
        fs.unlinkSync(actualFile);
        throw new Error(
          `Audio is too large (${sizeMb.toFixed(1)}MB). Limit is ${maxSizeMb}MB.`
        );
      }

      return {
        title,
        uploader,
        duration,
        thumbnail,
        filePath: actualFile,
        fileSize: stats.size,
        mimeType: "audio/mp3",
        isAudio: true,
      };
    } catch (error: any) {
      console.error("[SocialDownloader] downloadAudio error:", error.message);
      throw error;
    }
  }

  /**
   * Search YouTube for a song and download highest-fidelity audio
   */
  public static async searchAndDownloadYouTubeAudio(
    query: string,
    maxSizeMb = 50
  ): Promise<MediaDownloadResult> {
    const isUrl = /^https?:\/\//i.test(query.trim());
    const searchTarget = isUrl ? query.trim() : `ytsearch1:${query.trim()}`;
    return this.downloadAudio(searchTarget, maxSizeMb);
  }
}
