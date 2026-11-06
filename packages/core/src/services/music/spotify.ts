import axios from "axios";
import { JioSaavnService, SongMetadata } from "./jiosaavn.js";
import { SocialDownloader, MediaDownloadResult } from "../media/socialDownloader.js";

export interface SpotifyTrackInfo {
  title: string;
  artist: string;
  thumbnail?: string;
  sourceUrl: string;
}

export class SpotifyService {
  /**
   * Resolve Spotify track metadata via public oEmbed endpoint
   */
  public static async getTrackInfo(spotifyUrl: string): Promise<SpotifyTrackInfo | null> {
    try {
      const oembedUrl = `https://open.spotify.com/oembed?url=${encodeURIComponent(
        spotifyUrl
      )}`;
      const response = await axios.get(oembedUrl, { timeout: 10000 });
      const data = response.data;

      if (!data || !data.title) return null;

      // Title in Spotify oEmbed is often in format "Song Title" or "Song Title by Artist"
      // or "Artist - Song Title"
      let fullTitle = data.title;
      let artist = "";
      let title = fullTitle;

      if (fullTitle.includes(" by ")) {
        const parts = fullTitle.split(" by ");
        title = parts[0].trim();
        artist = parts[1].trim();
      } else if (fullTitle.includes(" - ")) {
        const parts = fullTitle.split(" - ");
        artist = parts[0].trim();
        title = parts[1].trim();
      }

      return {
        title,
        artist,
        thumbnail: data.thumbnail_url,
        sourceUrl: spotifyUrl,
      };
    } catch (error: any) {
      console.error("[SpotifyService] oEmbed resolution failed:", error.message);
      return null;
    }
  }

  /**
   * Search and download the best audio matching a Spotify track
   */
  public static async downloadSpotifyTrack(spotifyUrl: string): Promise<{
    metadata: SpotifyTrackInfo;
    saavnMatch?: SongMetadata;
    audioFile?: MediaDownloadResult;
  } | null> {
    const info = await this.getTrackInfo(spotifyUrl);
    if (!info) return null;

    const query = `${info.title} ${info.artist}`.trim();

    // Try JioSaavn 320kbps first
    const saavnResults = await JioSaavnService.searchSongs(query, 3);
    if (saavnResults.length > 0) {
      return {
        metadata: info,
        saavnMatch: saavnResults[0],
      };
    }

    // Fallback to YouTube Music high-quality extraction
    const audio = await SocialDownloader.searchAndDownloadYouTubeAudio(query);
    return {
      metadata: info,
      audioFile: audio,
    };
  }
}
