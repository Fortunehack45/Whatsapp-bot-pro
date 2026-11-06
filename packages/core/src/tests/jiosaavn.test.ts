import test from "node:test";
import assert from "node:assert";
import { JioSaavnService } from "../services/music/jiosaavn.js";

test("JioSaavnService stream selection", () => {
  // Test 320kbps upgrade when supported
  const originalUrl =
    "https://aac.saavncdn.com/123/sample_song_96.mp4?extra=123";
  const stream320 = JioSaavnService.selectBestStream(originalUrl, true);
  assert.ok(stream320);
  assert.strictEqual(stream320.bitrate, 320);
  assert.ok(stream320.url.includes("_320.mp4"));

  // Test keeping original when 320 is not supported
  const streamOriginal = JioSaavnService.selectBestStream(originalUrl, false);
  assert.ok(streamOriginal);
  assert.strictEqual(streamOriginal.bitrate, 96);
  assert.ok(streamOriginal.url.includes("_96.mp4"));
});

test("JioSaavnService decrypt empty string returns empty", () => {
  const result = JioSaavnService.decryptUrl("");
  assert.strictEqual(result, "");
});
