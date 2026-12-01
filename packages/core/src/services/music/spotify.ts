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
   * Resolve Spotify track metadata via oEmbed API first, then webpage scraping fallback
   */
  public static async getTrackInfo(rawUrl: string): Promise<SpotifyTrackInfo | null> {
    let spotifyUrl = rawUrl.trim();
    let title = "";
    let artist = "";
    let thumbnail: string | undefined;

    // Follow redirects for shortlinks (e.g. spotify.link or spoti.fi)
    if (spotifyUrl.includes("spotify.link") || spotifyUrl.includes("spoti.fi")) {
      try {
        const headRes = await axios.get(spotifyUrl, {
          maxRedirects: 5,
          timeout: 8000,
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
        });
        if (headRes.request?.res?.responseUrl) {
          spotifyUrl = headRes.request.res.responseUrl;
        }
      } catch (_) {}
    }

    // 1. Official Spotify oEmbed API (Fastest and most accurate)
    try {
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyUrl)}`;
      const oembedRes = await axios.get(oembedUrl, {
        timeout: 8000,
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        },
      });
      const data = oembedRes.data;
      if (data && data.title) {
        thumbnail = data.thumbnail_url;
        const rawTitle = data.title.trim();
        // Format is often "Track Name by Artist Name"
        if (rawTitle.includes(" by ")) {
          const parts = rawTitle.split(" by ");
          title = parts[0].trim();
          artist = parts.slice(1).join(" by ").trim();
        } else {
          title = rawTitle;
        }
      }
    } catch (oembedErr: any) {
      console.warn("[SpotifyService] oEmbed resolution notice:", oembedErr.message);
    }

    // 2. Webpage HTML scraping fallback if oEmbed didn't yield both title and artist
    if (!title || !artist) {
      try {
        const response = await axios.get(spotifyUrl, {
          headers: {
            "User-Agent":
              "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          },
          timeout: 10000,
        });

        const html = response.data;

        const decodeEntities = (s: string) =>
          s
            .replace(/&amp;/g, "&")
            .replace(/&#39;|&#x27;/g, "'")
            .replace(/&quot;/g, '"')
            .replace(/&middot;|&#183;|&#xb7;/gi, "·")
            .trim();

        // Exact artist tag on Spotify track pages
        const musicianMatch = html.match(/music:musician_description["']\s+content=["']([^"']+)["']/i);
        if (musicianMatch && !artist) {
          artist = decodeEntities(musicianMatch[1]);
        }

        // OpenGraph meta tags: og:title and og:description
        const ogTitleMatch = html.match(/property=["']og:title["']\s+content=["']([^"']+)["']/i);
        if (ogTitleMatch && !title) {
          title = decodeEntities(ogTitleMatch[1]);
        }

        const ogDescMatch = html.match(/property=["']og:description["']\s+content=["']([^"']+)["']/i);
        if (ogDescMatch && !artist) {
          const decodedDesc = decodeEntities(ogDescMatch[1]);
          const parts = decodedDesc.split(/\s*[·•]\s*/);
          if (parts.length > 0 && parts[0]) {
            artist = parts[0].trim();
          }
        }

        const pageTitleMatch = html.match(/<title>([^<]+)<\/title>/i);
        if (pageTitleMatch && (!title || !artist)) {
          const raw = decodeEntities(pageTitleMatch[1]).replace(/\s*\|\s*Spotify\s*$/i, "").trim();
          const byMatch = raw.match(/^(.+?)\s+-\s+(?:song and lyrics by|song by|single by)\s+(.+)$/i);
          if (byMatch) {
            if (!title) title = byMatch[1].trim();
            if (!artist) artist = byMatch[2].trim();
          } else if (!title) {
            title = raw;
          }
        }

        const ogImageMatch = html.match(/property=["']og:image["']\s+content=["']([^"']+)["']/i);
        if (ogImageMatch && !thumbnail) {
          thumbnail = ogImageMatch[1];
        }
      } catch (err: any) {
        console.warn("[SpotifyService] HTML page scraping notice:", err.message);
      }
    }

    if (!title) return null;

    return {
      title,
      artist: artist || "",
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

    // Never include placeholder words like "Spotify Artist" in YouTube search query
    const cleanArtist =
      info.artist && info.artist.toLowerCase() !== "spotify artist" ? info.artist : "";
    const query = `${info.title} ${cleanArtist} official audio`.replace(/\s+/g, " ").trim();
    console.log(`[SpotifyService] Resolved Spotify track: "${info.title}" by "${cleanArtist || "Unknown"}". Extracting audio with query: "${query}"...`);

    const audio = await SocialDownloader.searchAndDownloadYouTubeAudio(query);
    return {
      metadata: info,
      audioFile: audio,
    };
  }
}
