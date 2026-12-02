import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { promisify } from "node:util";
import ffmpegPath from "ffmpeg-static";

const execFileAsync = promisify(execFile);
const ffmpegBinary: string | null = (typeof ffmpegPath === "string" ? ffmpegPath : (ffmpegPath as any)?.default || null);
const ytdlpBinary = (process.env.YTDLP_PATH || "yt-dlp").trim();

function formatYtDlpError(error: any): Error {
  if (error?.code === "ENOENT") {
    return new Error(
      "yt-dlp is not installed on this host. Deploy using the included Dockerfile (Render, Railway, Fly.io, VPS) or install yt-dlp and set YTDLP_PATH."
    );
  }
  return error instanceof Error ? error : new Error(String(error));
}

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

      const { stdout } = await execFileAsync(ytdlpBinary, args, { timeout: 30000 });
      return JSON.parse(stdout);
    } catch (error: any) {
      const formatted = formatYtDlpError(error);
      console.error("[SocialDownloader] getInfo error:", formatted.message);
      throw new Error(`Failed to fetch media metadata: ${formatted.message}`);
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

      await execFileAsync(ytdlpBinary, args, { timeout: 120000 });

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
      const formatted = formatYtDlpError(error);
      console.error("[SocialDownloader] downloadVideo error:", formatted.message);
      throw formatted;
    }
  }

  /**
   * Download audio from YouTube / SoundCloud / etc.
   * Uses yt-dlp + ffmpeg-static (never requires ffprobe).
   */
  public static async downloadAudio(
    urlOrQuery: string,
    maxSizeMb = 50
  ): Promise<MediaDownloadResult> {
    this.ensureTempDir();
    const timestamp = Date.now();
    const trimmed = urlOrQuery.trim();
    const isUrlOrSearch = /^(https?:\/\/|ytsearch\d*:|scsearch\d*:)/i.test(trimmed);
    const target = isUrlOrSearch ? trimmed : `ytsearch1:${trimmed}`;
    const rawQueryDisplay = trimmed.replace(/^ytsearch\d*:/i, "").trim();

    const rawTemplate = path.join(this.TEMP_DIR, `aud_${timestamp}_raw.%(ext)s`);
    const finalMp3Path = path.join(this.TEMP_DIR, `aud_${timestamp}.mp3`);

    try {
      const info = await this.getInfo(target).catch(() => ({}));
      const title = info.title || (/^https?:\/\//i.test(trimmed) ? "Audio" : rawQueryDisplay);
      const uploader = info.uploader || info.artist || info.channel || "";
      const duration = info.duration || 0;
      const thumbnail = info.thumbnail || "";

      // Step 1: Download best audio (or fallback format 18) WITHOUT invoking ffprobe
      const dlArgs = [
        "--no-warnings",
        "--no-playlist",
        "--extractor-args",
        "youtube:player_client=android,web",
        "-f",
        "bestaudio[ext=m4a]/bestaudio/best[ext=mp4]/18/best",
        "-o",
        rawTemplate,
        target,
      ];

      await execFileAsync(ytdlpBinary, dlArgs, { timeout: 120000 });

      const files = fs.readdirSync(this.TEMP_DIR);
      const rawMatch = files.find((f) => f.startsWith(`aud_${timestamp}_raw`));
      if (!rawMatch) {
        throw new Error("Downloaded audio file not found on disk");
      }

      const rawFilePath = path.join(this.TEMP_DIR, rawMatch);
      let actualFile = rawFilePath;
      let mimeType = "audio/mp4";

      // Step 2: Convert to clean universal MP3 using bundled ffmpeg-static (zero ffprobe dependency)
      if (ffmpegBinary) {
        try {
          await execFileAsync(
            ffmpegBinary,
            [
              "-y",
              "-i",
              rawFilePath,
              "-vn",
              "-codec:a",
              "libmp3lame",
              "-b:a",
              "192k",
              finalMp3Path,
            ],
            { timeout: 90000 }
          );

          if (fs.existsSync(finalMp3Path) && fs.statSync(finalMp3Path).size > 0) {
            actualFile = finalMp3Path;
            mimeType = "audio/mpeg";
            try {
              fs.unlinkSync(rawFilePath);
            } catch (_) {}
          }
        } catch (ffErr: any) {
          console.warn("[SocialDownloader] ffmpeg mp3 transcode fallback to raw audio:", ffErr.message);
        }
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
        mimeType,
        isAudio: true,
      };
    } catch (error: any) {
      const formatted = formatYtDlpError(error);
      console.error("[SocialDownloader] downloadAudio error:", formatted.message);
      throw formatted;
    }
  }

  /**
   * Search YouTube for a song and download highest-fidelity audio
   */
  public static async searchAndDownloadYouTubeAudio(
    query: string,
    maxSizeMb = 50
  ): Promise<MediaDownloadResult> {
    const trimmed = query.trim();
    const isUrlOrSearch = /^(https?:\/\/|ytsearch\d*:)/i.test(trimmed);
    const searchTarget = isUrlOrSearch ? trimmed : `ytsearch1:${trimmed}`;
    return this.downloadAudio(searchTarget, maxSizeMb);
  }
}
