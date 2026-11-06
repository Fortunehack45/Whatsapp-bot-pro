import axios from "axios";
import { SocialDownloader, MediaDownloadResult } from "../media/socialDownloader.js";

export interface SpotifyTrackInfo {
  title: string;
  artist: string;
  thumbnail?: string;
  sourceUrl: string;
}

export class SpotifyService {
  /**
   * Resolve Spotify track metadata via webpage scraping + oEmbed fallback
   */
  public static async getTrackInfo(spotifyUrl: string): Promise<SpotifyTrackInfo | null> {
    let title = "";
    let artist = "";
    let thumbnail: string | undefined;

    try {
      // 1. Fetch Spotify page HTML to extract exact title and artist
      const response = await axios.get(spotifyUrl, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
        timeout: 10000,
      });

      const html = response.data;

      // Extract from page <title>: e.g. "Song Name - song and lyrics by Artist | Spotify"
      const pageTitleMatch = html.match(/<title>([^<]+)<\/title>/i);
      if (pageTitleMatch) {
        const raw = pageTitleMatch[1].replace(/\s*\|\s*Spotify\s*$/i, "").trim();
        const byMatch = raw.match(/^(.+?)\s+-\s+(?:song and lyrics by|song by|single by)\s+(.+)$/i);
        if (byMatch) {
          title = byMatch[1].trim();
          artist = byMatch[2].trim();
        } else {
          title = raw;
        }
      }

      // Extract from og:description: e.g. "Artist · Album · Song · Year"
      const ogDescMatch = html.match(/property="og:description"\s+content="([^"]+)"/i);
      if (ogDescMatch && !artist) {
        const parts = ogDescMatch[1].split(" · ");
        if (parts.length > 0) artist = parts[0].trim();
      }

      // Extract og:image thumbnail
      const ogImageMatch = html.match(/property="og:image"\s+content="([^"]+)"/i);
      if (ogImageMatch) {
        thumbnail = ogImageMatch[1];
      }
    } catch (err: any) {
      console.warn("[SpotifyService] HTML page scraping failed, trying oEmbed:", err.message);
    }

    // 2. Fallback to oEmbed if title or artist is missing
    if (!title || !artist) {
      try {
        const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`;
        const oembedRes = await axios.get(oembedUrl, { timeout: 10000 });
        const data = oembedRes.data;
        if (data && data.title) {
          if (!title) title = data.title;
          if (!thumbnail) thumbnail = data.thumbnail_url;
          if (!artist && data.title.includes(" by ")) {
            const parts = data.title.split(" by ");
            title = parts[0].trim();
            artist = parts[1].trim();
          }
        }
      } catch (oembedErr: any) {
        console.warn("[SpotifyService] oEmbed fallback warning:", oembedErr.message);
      }
    }

    if (!title) return null;

    return {
      title,
      artist,
      thumbnail,
      sourceUrl: spotifyUrl,
    };
  }

  /**
   * Search and download the high-fidelity audio matching a Spotify track
   */
  public static async downloadSpotifyTrack(spotifyUrl: string): Promise<{
    metadata: SpotifyTrackInfo;
    audioFile: MediaDownloadResult;
  } | null> {
    const info = await this.getTrackInfo(spotifyUrl);
    if (!info) return null;

    const query = `${info.title} ${info.artist}`.trim();
    console.log(`[SpotifyService] Resolved Spotify track: "${info.title}" by "${info.artist}". Extracting audio...`);

    // Download exact track using hardened YouTube Music extractor
    const audio = await SocialDownloader.searchAndDownloadYouTubeAudio(query);
    return {
      metadata: info,
      audioFile: audio,
    };
  }
}
