import test from "node:test";
import assert from "node:assert";
import { encryptDesEcbBase64, decryptDesEcbBase64 } from "../utils/desEcb.js";
import { JioSaavnService } from "../services/music/jiosaavn.js";
import { AntiSpamEngine } from "../utils/antiSpam.js";
import { FirebaseBotService } from "../services/database/firebaseService.js";
import { MediaCache } from "../cache/mediaCache.js";

test("Pure TS DES-ECB encrypts and decrypts JioSaavn URLs accurately", () => {
  const sampleUrl = "https://aac.saavncdn.com/420/sample_track_320.mp4";
  const encrypted = encryptDesEcbBase64(sampleUrl, "38346591");
  const decrypted = JioSaavnService.decryptUrl(encrypted);
  assert.strictEqual(decrypted, sampleUrl);

  const directDecrypted = decryptDesEcbBase64(encrypted, "38346591");
  assert.strictEqual(directDecrypted, sampleUrl);
});

test("AntiSpamEngine deduplicates IDs across restarts, rejects pre-boot replays, and rate-limits floods", () => {
  const nowSec = Math.floor(Date.now() / 1000);
  AntiSpamEngine.reset(Date.now() - 10_000);

  // First arrival after boot allowed
  assert.strictEqual(AntiSpamEngine.shouldProcessMessage("msg_persist_1", nowSec), true);
  // Duplicate ID blocked immediately
  assert.strictEqual(AntiSpamEngine.shouldProcessMessage("msg_persist_1", nowSec), false);
  // Simulate full server restart (reload from disk) -> STILL blocked!
  AntiSpamEngine.reloadFromDisk(Date.now() - 10_000);
  assert.strictEqual(AntiSpamEngine.shouldProcessMessage("msg_persist_1", nowSec), false);

  // Message sent 30 seconds BEFORE bot booted is rejected even if unseen (prevents restart replay!)
  AntiSpamEngine.reset(Date.now());
  assert.strictEqual(AntiSpamEngine.shouldProcessMessage("msg_before_boot", nowSec - 30), false);
  // Stale message from 10 minutes ago blocked
  assert.strictEqual(AntiSpamEngine.shouldProcessMessage("msg_old", nowSec - 600), false);

  // Rate limit allows 6 commands in 10s, blocks 7th
  for (let i = 0; i < 6; i++) {
    assert.strictEqual(AntiSpamEngine.checkRateLimit("123@s.whatsapp.net").allowed, true);
  }
  const blocked = AntiSpamEngine.checkRateLimit("123@s.whatsapp.net");
  assert.strictEqual(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 1);
  AntiSpamEngine.reset();
});

test("FirebaseBotService supports multi-user auth, multi-number vault, PFPs, and contact rules", async () => {
  const testEmail = `test_${Date.now()}@gmail.com`;
  const user = await FirebaseBotService.registerUser({
    email: testEmail,
    password: "securePassword123",
    displayName: "Test User",
  });
  assert.strictEqual(user.email, testEmail);
  assert.strictEqual((user as any).passwordHash, undefined);

  // Correct password succeeds
  const authed = await FirebaseBotService.authenticateUser({
    email: testEmail,
    password: "securePassword123",
  });
  assert.strictEqual(authed.uid, user.uid);

  // Wrong password rejects
  await assert.rejects(
    FirebaseBotService.authenticateUser({
      email: testEmail,
      password: "wrongPassword",
    })
  );

  // Link secondary number ending in 65
  const phone65 = `2348099999965`;
  await FirebaseBotService.linkWhatsAppNumber(user.uid, phone65, {
    label: "Line ending in 65",
    status: "connected",
  });

  // Store deleted message under number ending in 65
  await FirebaseBotService.recordDeletedMessage(phone65, {
    id: `del_${Date.now()}`,
    senderJid: "2348011111111@s.whatsapp.net",
    senderNumber: "2348011111111",
    chatJid: "2348011111111@s.whatsapp.net",
    timestamp: Date.now(),
    text: "Secret message before delete",
  });
  const deleted = FirebaseBotService.getDeletedMessages(phone65);
  assert.ok(deleted.length >= 1);
  assert.strictEqual(deleted[0].text, "Secret message before delete");

  // Save View-Once media under number ending in 65
  await FirebaseBotService.saveViewOnceMedia(phone65, {
    id: `vo_${Date.now()}`,
    senderJid: "2348011111111@s.whatsapp.net",
    senderNumber: "2348011111111",
    fromChatJid: "2348011111111@s.whatsapp.net",
    mediaType: "image",
    mediaBase64: "iVBORw0KGgo=",
    caption: "View-Once test photo",
    timestamp: Date.now(),
  });
  const savedVo = FirebaseBotService.getSavedViewOnce(phone65);
  assert.ok(savedVo.length >= 1);
  assert.strictEqual(savedVo[0].mediaType, "image");

  // Save PFP under number ending in 65
  await FirebaseBotService.saveProfilePicture(phone65, {
    id: `pfp_${Date.now()}`,
    targetNumber: "2348011111111",
    targetJid: "2348011111111@s.whatsapp.net",
    timestamp: Date.now(),
    imageBase64: "iVBORw0KGgo=",
    caption: "Test PFP",
  });
  const pfps = FirebaseBotService.getSavedProfilePictures(phone65);
  assert.ok(pfps.length >= 1);

  // Disable `.play` for specific contact on number ending in 65
  FirebaseBotService.updateContactCommandSettings(phone65, "2348022222222@s.whatsapp.net", ["play", "ai"]);
  assert.strictEqual(
    FirebaseBotService.isCommandDisabled(phone65, "2348022222222@s.whatsapp.net", "play"),
    true
  );
  assert.strictEqual(
    FirebaseBotService.isCommandDisabled(phone65, "2348022222222@s.whatsapp.net", "ping"),
    false
  );

  // Admin stats report users & numbers
  const stats = FirebaseBotService.getAdminStats();
  assert.ok(stats.totalUsers >= 2);
  assert.ok(stats.totalNumbers >= 1);
});

test("MediaCache preserves Uint8Array/Buffer mediaKey intact across disk JSON round-trip", () => {
  const id = `vo_buf_roundtrip_${Date.now()}`;
  const key = Buffer.from("0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20", "hex");
  const payload = {
    key: { id, remoteJid: "123@lid" },
    message: {
      imageMessage: {
        mimetype: "image/jpeg",
        mediaKey: new Uint8Array(key),
        directPath: "/v/test.enc",
      },
    },
  };

  MediaCache.setViewOnce({
    id,
    senderJid: "123@lid",
    fromChatJid: "123@lid",
    timestamp: Date.now(),
    messagePayload: payload,
    mediaType: "image",
    caption: "Roundtrip test",
  });

  // Simulate full restart by clearing in-memory cache and reloading from disk JSON
  MediaCache.clearMemoryForTest();
  const reloaded = MediaCache.getViewOnce(id);
  assert.ok(reloaded, "Reloaded entry must exist");
  const reloadedKey = reloaded.messagePayload?.message?.imageMessage?.mediaKey;
  assert.ok(Buffer.isBuffer(reloadedKey), "mediaKey must reload as a real Buffer, not plain object");
  assert.strictEqual(reloadedKey.toString("hex"), key.toString("hex"));

  MediaCache.deleteViewOnce(id);
});
