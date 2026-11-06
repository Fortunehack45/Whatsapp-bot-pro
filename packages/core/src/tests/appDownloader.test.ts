import test from "node:test";
import assert from "node:assert";
import { AppDownloader } from "../services/media/appDownloader.js";

test("AppDownloader searchApps returns results", async () => {
  const apps = await AppDownloader.searchApps("vlc", 2);
  assert.ok(Array.isArray(apps));
  if (apps.length > 0) {
    const first = apps[0];
    assert.ok(first.name);
    assert.ok(first.downloadUrl);
    assert.ok(first.downloadUrl.endsWith(".apk"));
  }
});
