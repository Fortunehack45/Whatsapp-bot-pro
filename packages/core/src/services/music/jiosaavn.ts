import CryptoJS from "crypto-js";
import axios from "axios";

export interface SongMetadata {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: number;
  image: string;
  downloadUrl: string;
  bitrate: number;
  has320: boolean;
}

export class JioSaavnService {
  private static readonly BASE_URL = "https://www.jiosaavn.com/api.php";
  private static readonly DES_KEY = CryptoJS.enc.Utf8.parse("38346591");

  /**
   * Decrypts JioSaavn encrypted_media_url using pure JS DES-ECB (works across all Node/OpenSSL versions)
   */
  public static decryptUrl(encryptedUrl: string): string {
    if (!encryptedUrl || encryptedUrl.trim() === "") return "";
    try {
      const decrypted = CryptoJS.DES.decrypt(
        encryptedUrl,
        this.DES_KEY,
        {
          mode: CryptoJS.mode.ECB,
          padding: CryptoJS.pad.Pkcs7,
        }
      );
      return decrypted.toString(CryptoJS.enc.Utf8).trim();
    } catch (err) {
      return "";
    }
  }

  /**
   * Rewrites CDN URL to 320kbps if supported, matching Vibra Music implementation
   */
  public static selectBestStream(
    decryptedUrl: string,
    supports320: boolean
  ): { url: string; bitrate: number } | null {
    if (!decryptedUrl) return null;

    const regex = /_(48|96|160|320)\.(mp4|aac|mp3)(?=[?#]|$)/i;
    const match = decryptedUrl.match(regex);

    if (!match) {
      return { url: decryptedUrl, bitrate: 160 };
    }

    const currentBitrate = parseInt(match[1], 10);
    const extension = match[2];

    if (!supports320) {
      return { url: decryptedUrl, bitrate: currentBitrate };
    }

    const rewritten = decryptedUrl.replace(regex, `_320.${extension}`);
    return { url: rewritten, bitrate: 320 };
  }

  /**
   * Search for songs
   */
  public static async searchSongs(query: string, limit = 10): Promise<SongMetadata[]> {
    try {
      const response = await axios.get(this.BASE_URL, {
        params: {
          __call: "search.getResults",
          _format: "json",
          _marker: "0",
          api_version: "4",
          ctx: "android",
          q: query,
          p: "1",
          n: limit.toString(),
        },
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36",
          Cookie: "explicit_content=1",
        },
        timeout: 10000,
      });

      const data = response.data;
      const results = data?.results || [];
      const songs: SongMetadata[] = [];

      for (const item of results) {
        const moreInfo = item.more_info || {};
        const encUrl = moreInfo.encrypted_media_url || "";
        const supports320 =
          moreInfo["320kbps"] === "true" || moreInfo["320kbps"] === true;
        const decrypted = this.decryptUrl(encUrl);
        const stream = this.selectBestStream(decrypted, supports320);

        if (stream) {
          // Parse primary artists
          const primaryArtists =
            moreInfo.artistMap?.primary_artists
              ?.map((a: { name: string }) => a.name)
              .join(", ") ||
            item.singers ||
            item.music ||
            "Unknown Artist";

          // Format image to 500x500
          let image = item.image || "";
          image = image.replace(/150x150\.jpg/g, "500x500.jpg");

          songs.push({
            id: item.id,
            title: decodeHtmlEntities(item.title || "Unknown Song"),
            artist: decodeHtmlEntities(primaryArtists),
            album: decodeHtmlEntities(moreInfo.album || ""),
            duration: parseInt(moreInfo.duration || "0", 10),
            image,
            downloadUrl: stream.url,
            bitrate: stream.bitrate,
            has320: supports320,
          });
        }
      }

      return songs;
    } catch (error) {
      console.error("[JioSaavn] Search failed:", error);
      return [];
    }
  }

  /**
   * Get single song details by ID
   */
  public static async getSongDetails(songId: string): Promise<SongMetadata | null> {
    try {
      const response = await axios.get(this.BASE_URL, {
        params: {
          __call: "song.getDetails",
          _format: "json",
          _marker: "0",
          api_version: "4",
          ctx: "android",
          pids: songId,
        },
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
          Cookie: "explicit_content=1",
        },
        timeout: 10000,
      });

      const data = response.data;
      let rawSong = null;
      if (data?.songs && Array.isArray(data.songs) && data.songs.length > 0) {
        rawSong = data.songs[0];
      } else if (data?.[songId]) {
        rawSong = data[songId];
      }

      if (!rawSong) return null;

      const moreInfo = rawSong.more_info || {};
      const encUrl = moreInfo.encrypted_media_url || "";
      const supports320 =
        moreInfo["320kbps"] === "true" || moreInfo["320kbps"] === true;
      const decrypted = this.decryptUrl(encUrl);
      const stream = this.selectBestStream(decrypted, supports320);

      if (!stream) return null;

      const primaryArtists =
        moreInfo.artistMap?.primary_artists
          ?.map((a: { name: string }) => a.name)
          .join(", ") ||
        rawSong.singers ||
        "Unknown Artist";

      let image = rawSong.image || "";
      image = image.replace(/150x150\.jpg/g, "500x500.jpg");

      return {
        id: rawSong.id,
        title: decodeHtmlEntities(rawSong.title || "Unknown Song"),
        artist: decodeHtmlEntities(primaryArtists),
        album: decodeHtmlEntities(moreInfo.album || ""),
        duration: parseInt(moreInfo.duration || "0", 10),
        image,
        downloadUrl: stream.url,
        bitrate: stream.bitrate,
        has320: supports320,
      };
    } catch (error) {
      console.error("[JioSaavn] GetDetails failed:", error);
      return null;
    }
  }
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#039;/g, "'")
    .replace(/&nbsp;/g, " ");
}
