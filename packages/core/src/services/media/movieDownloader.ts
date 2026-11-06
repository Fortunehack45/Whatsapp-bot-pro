import axios from "axios";

export interface MovieTorrent {
  url: string;
  hash: string;
  quality: string;
  type: string;
  seeds: number;
  peers: number;
  size: string;
  magnetUrl: string;
}

export interface MovieItem {
  id: number;
  title: string;
  year: number;
  rating: number;
  runtime: number;
  genres: string[];
  summary: string;
  poster: string;
  torrents: MovieTorrent[];
}

export class MovieDownloader {
  private static readonly YTS_DOMAINS = [
    "https://yts.mx/api/v2/list_movies.json",
    "https://yts.lt/api/v2/list_movies.json",
    "https://yts.pm/api/v2/list_movies.json",
    "https://yts.do/api/v2/list_movies.json",
  ];
  private static readonly TRACKERS = [
    "udp://glotorrents.pw:6969/announce",
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://torrent.gresille.org:80/announce",
    "udp://tracker.openbittorrent.com:80",
    "udp://tracker.coppersurfer.tk:6969",
    "udp://tracker.leechers-paradise.org:6969",
    "udp://p4p.arenabg.ch:1337",
    "udp://tracker.internetwarriors.net:1337",
  ];

  /**
   * Search movies by title with mirror fallbacks
   */
  public static async searchMovies(query: string, limit = 5): Promise<MovieItem[]> {
    for (const endpoint of this.YTS_DOMAINS) {
      try {
        const response = await axios.get(endpoint, {
          params: {
            query_term: query,
            limit,
          },
          timeout: 5000,
        });

        const moviesData = response.data?.data?.movies;
        if (!moviesData || !Array.isArray(moviesData)) {
          continue;
        }

        return moviesData.map((m: any) => {
          const torrents: MovieTorrent[] = (m.torrents || []).map((t: any) => {
            const trackerString = this.TRACKERS.map(
              (tr) => `&tr=${encodeURIComponent(tr)}`
            ).join("");
            const magnetUrl = `magnet:?xt=urn:btih:${t.hash}&dn=${encodeURIComponent(
              m.title + " " + t.quality
            )}${trackerString}`;

            return {
              url: t.url,
              hash: t.hash,
              quality: t.quality,
              type: t.type,
              seeds: t.seeds || 0,
              peers: t.peers || 0,
              size: t.size,
              magnetUrl,
            };
          });

          return {
            id: m.id,
            title: m.title_long || `${m.title} (${m.year})`,
            year: m.year,
            rating: m.rating,
            runtime: m.runtime,
            genres: m.genres || [],
            summary: m.summary || m.synopsis || "No synopsis available.",
            poster: m.large_cover_image || m.medium_cover_image || "",
            torrents,
          };
        });
      } catch (err: any) {
        // Try next mirror
      }
    }

    return [];
  }
}
