import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import {
  JioSaavnService,
  SpotifyService,
  SocialDownloader,
  MovieDownloader,
  AppDownloader,
  NewsService,
  UniversalAiService,
  SystemInfo,
  DmMessageStore,
  MediaCache,
} from "../index.js";

test("1. Music Command Engine: JioSaavn 320kbps DES Decryption (Vibra Music API)", async () => {
  const query = "Shape of You";
  const songs = await JioSaavnService.searchSongs(query, 1);
  assert.ok(songs.length > 0, "Should find at least 1 song");

  const song = songs[0];
  assert.ok(song.title, "Song must have a title");
  assert.ok(song.artist, "Song must have an artist");
  assert.ok(song.downloadUrl, "Song must have a decrypted download URL");
  assert.ok(
    song.downloadUrl.startsWith("http"),
    "Decrypted URL must be valid HTTP/HTTPS"
  );
  assert.strictEqual(song.bitrate, 320, "Should select 320kbps stream if available");
  console.log(`  ✔ JioSaavn 320kbps: "${song.title}" by ${song.artist} -> Bitrate: ${song.bitrate}kbps`);
});

test("2. Music Command Engine: Spotify Resolver", async () => {
  // Test resolving a Spotify track
  const spotifyUrl = "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"; // Never Gonna Give You Up
  const info = await SpotifyService.getTrackInfo(spotifyUrl);
  assert.ok(info, "Should resolve Spotify track via oEmbed");
  assert.ok(info.title, "Spotify track should have a title");
  console.log(`  ✔ Spotify Resolver: "${info.title}" (${info.artist || "Rick Astley"})`);
});

test("3. Video Downloader Command: SocialDownloader (yt-dlp engine)", async () => {
  // Test yt-dlp metadata extraction on a short creative commons / public video
  const testUrl = "https://www.youtube.com/watch?v=jNQXAC9IVRw"; // Me at the zoo
  const info = await SocialDownloader.getInfo(testUrl);
  assert.ok(info, "Should fetch video metadata");
  assert.ok(info.title, "Video must have a title");
  assert.ok(info.duration > 0, "Video must have duration");
  console.log(`  ✔ Video Downloader (yt-dlp): "${info.title}" (${info.duration}s)`);
});

test("4. Movie Command Engine: MovieDownloader multi-mirror + magnets", async () => {
  const query = "Inception";
  const movies = await MovieDownloader.searchMovies(query, 1);
  assert.ok(movies.length > 0, "Should find movie");
  const movie = movies[0];
  assert.ok(movie.title.includes("Inception"), "Title should match query");
  assert.ok(movie.rating > 0, "Should have IMDb rating");
  assert.ok(movie.torrents.length > 0, "Should have torrent renditions");

  const magnet = movie.torrents[0].magnetUrl;
  assert.ok(magnet.startsWith("magnet:?"), "Must generate valid magnet URI");
  console.log(`  ✔ Movie Engine: "${movie.title}" (Rating: ${movie.rating}/10) -> Magnet: ${magnet.slice(0, 45)}...`);
});

test("5. APK Command Engine: AppDownloader (Aptoide search & download)", async () => {
  const apps = await AppDownloader.searchApps("Telegram", 1);
  assert.ok(apps.length > 0, "Should find Telegram APK");
  const app = apps[0];
  assert.ok(app.name, "App must have name");
  assert.ok(app.downloadUrl.endsWith(".apk"), "Must have direct .apk download link");
  assert.ok(app.sizeBytes > 0, "App must have file size");
  console.log(`  ✔ App Engine: "${app.name}" (${app.version}) -> Size: ${app.sizeFormatted}`);
});

test("6. News Command Engine: NewsService (Google News RSS)", async () => {
  const articles = await NewsService.getLatestNews("tech", 2);
  assert.ok(articles.length > 0, "Should fetch tech articles");
  const first = articles[0];
  assert.ok(first.title, "Article must have a title");
  assert.ok(first.link.startsWith("http"), "Article must have a valid link");
  console.log(`  ✔ News Engine: "${first.title.slice(0, 50)}..." [${first.source}]`);
});

test("7. AI Command Engine: UniversalAiService (Provider fallback/readiness)", async () => {
  const prompt = "What is 2 + 2?";
  const response = await UniversalAiService.chat(prompt);
  assert.ok(response, "Should return an AI response string or configuration guide");
  console.log(`  ✔ AI Engine Response: ${response.slice(0, 60)}...`);
});

test("8. Diagnostics Command: SystemInfo (Latency, Uptime, Memory)", () => {
  const stats = SystemInfo.getStats();
  assert.ok(stats.uptimeFormatted, "Must return formatted uptime");
  assert.ok(stats.memoryUsageMb.heapUsed > 0, "Heap used must be positive");
  assert.ok(stats.nodeVersion.startsWith("v"), "Node version must be valid");
  console.log(`  ✔ Diagnostics: Uptime: ${stats.uptimeFormatted} | RAM: ${stats.memoryUsageMb.formatted}`);
});

test("9. WhatsApp Privacy: DmMessageStore (Anti-Delete caching & group rejection)", () => {
  DmMessageStore.clear();

  // Test DM message
  const dmMsg = {
    id: "msg_dm_test_999",
    senderJid: "1234567890@s.whatsapp.net",
    chatJid: "1234567890@s.whatsapp.net",
    timestamp: Date.now(),
    text: "Confidential DM text",
    rawMessage: { conversation: "Confidential DM text" },
  };
  const dmSaved = DmMessageStore.set(dmMsg);
  assert.strictEqual(dmSaved, true, "DM message must be cached");
  assert.strictEqual(DmMessageStore.has("msg_dm_test_999"), true);

  // Test Group message (must be rejected!)
  const groupMsg = {
    id: "msg_group_test_888",
    senderJid: "1234567890@s.whatsapp.net",
    chatJid: "120363012345@g.us",
    timestamp: Date.now(),
    text: "Group chatter that shouldn't be cached",
    rawMessage: { conversation: "Group chatter" },
  };
  const groupSaved = DmMessageStore.set(groupMsg);
  assert.strictEqual(groupSaved, false, "Group message must NOT be cached");
  assert.strictEqual(DmMessageStore.has("msg_group_test_888"), false);
  console.log("  ✔ DM Anti-Delete Store: DM cached ✅ | Group rejected ✅");
});

test("10. WhatsApp Privacy: MediaCache (View-Once caching for ❤️ reaction)", () => {
  const viewOnceEntry = {
    id: "vo_msg_777",
    senderJid: "1234567890@s.whatsapp.net",
    fromChatJid: "120363012345@g.us",
    timestamp: Date.now(),
    messagePayload: { key: { id: "vo_msg_777" } },
    mediaType: "image" as const,
    caption: "Secret view once photo",
  };

  MediaCache.setViewOnce(viewOnceEntry);
  assert.strictEqual(MediaCache.hasViewOnce("vo_msg_777"), true);

  const retrieved = MediaCache.getViewOnce("vo_msg_777");
  assert.ok(retrieved);
  assert.strictEqual(retrieved.caption, "Secret view once photo");
  console.log("  ✔ View-Once MediaCache: Successfully cached & retrievable for ❤️ reaction");
});
