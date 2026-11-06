import test from "node:test";
import assert from "node:assert";
import { NewsService } from "../services/news/newsService.js";
import { MovieDownloader } from "../services/media/movieDownloader.js";

test("NewsService getLatestNews returns valid articles", async () => {
  const articles = await NewsService.getLatestNews("tech", 2);
  assert.ok(Array.isArray(articles));
  if (articles.length > 0) {
    assert.ok(articles[0].title);
    assert.ok(articles[0].link);
  }
});

test("MovieDownloader searchMovies returns movie results with magnet links", async () => {
  const movies = await MovieDownloader.searchMovies("Inception", 1);
  assert.ok(Array.isArray(movies));
  if (movies.length > 0) {
    const movie = movies[0];
    assert.ok(movie.title.includes("Inception"));
    assert.ok(movie.torrents.length > 0);
    assert.ok(movie.torrents[0].magnetUrl.startsWith("magnet:?"));
  }
});
