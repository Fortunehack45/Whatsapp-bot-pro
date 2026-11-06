import test from "node:test";
import assert from "node:assert";
import { SystemInfo } from "../utils/systemInfo.js";

test("SystemInfo formatUptime formats durations accurately", () => {
  // Test seconds
  const sec = SystemInfo.formatUptime(45);
  assert.strictEqual(sec, "45s");

  // Test minutes and seconds
  const minSec = SystemInfo.formatUptime(125);
  assert.strictEqual(minSec, "2m 5s");

  // Test hours, minutes, seconds
  const hourMinSec = SystemInfo.formatUptime(3665);
  assert.strictEqual(hourMinSec, "1h 1m 5s");

  // Test days, hours, minutes, seconds
  const dayHourMinSec = SystemInfo.formatUptime(90061);
  assert.strictEqual(dayHourMinSec, "1d 1h 1m 1s");
});

test("SystemInfo getMemoryUsage returns valid MB readings", () => {
  const mem = SystemInfo.getMemoryUsage();
  assert.ok(mem.heapUsed > 0);
  assert.ok(mem.rss > 0);
  assert.ok(mem.formatted.includes("MB"));
});

test("SystemInfo getStats returns complete snapshot", () => {
  const stats = SystemInfo.getStats();
  assert.ok(stats.uptimeFormatted);
  assert.ok(stats.memoryUsageMb);
  assert.ok(stats.nodeVersion.startsWith("v"));
  assert.ok(stats.platform);
});
