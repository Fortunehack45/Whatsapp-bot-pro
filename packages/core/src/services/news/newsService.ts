import axios from "axios";
import { parseStringPromise } from "xml2js";

export interface NewsArticle {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

export class NewsService {
  private static readonly TOPIC_URLS: Record<string, string> = {
    general: "https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en",
    world:
      "https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-US&gl=US&ceid=US:en",
    tech: "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-US&gl=US&ceid=US:en",
    technology:
      "https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-US&gl=US&ceid=US:en",
    business:
      "https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en",
    sports:
      "https://news.google.com/rss/headlines/section/topic/SPORTS?hl=en-US&gl=US&ceid=US:en",
    entertainment:
      "https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=en-US&gl=US&ceid=US:en",
    science:
      "https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=en-US&gl=US&ceid=US:en",
  };

  /**
   * Fetch latest headlines by category
   */
  public static async getLatestNews(
    category = "general",
    limit = 5
  ): Promise<NewsArticle[]> {
    const key = category.toLowerCase().trim();
    const url = this.TOPIC_URLS[key] || this.TOPIC_URLS.general;

    try {
      const response = await axios.get(url, {
        headers: {
          "User-Agent":
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)",
        },
        timeout: 10000,
      });

      const parsed = await parseStringPromise(response.data);
      const items = parsed?.rss?.channel?.[0]?.item || [];
      const articles: NewsArticle[] = [];

      for (let i = 0; i < Math.min(items.length, limit); i++) {
        const item = items[i];
        const rawTitle = item.title?.[0] || "Untitled";
        const link = item.link?.[0] || "";
        const pubDate = item.pubDate?.[0] || "";
        const source = item.source?.[0]?._ || "News";

        articles.push({
          title: rawTitle,
          link,
          pubDate,
          source,
        });
      }

      return articles;
    } catch (error: any) {
      console.error("[NewsService] getLatestNews error:", error.message);
      return [];
    }
  }
}
