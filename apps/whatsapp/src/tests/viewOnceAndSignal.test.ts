import test from "node:test";
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ViewOnceHandler } from "../handlers/viewOnceHandler.js";
import { sanitizeBloatedSignalSessions } from "../client.js";
import { MediaCache, FirebaseBotService } from "@bot/core";

test("ViewOnceHandler extracts media across all WhatsApp wrapper layers and validates mediaKey", () => {
  const realKey = Buffer.alloc(32, 7);

  // 1. Standard viewOnceMessageV2 image
  const voImage = ViewOnceHandler.extractViewOnce({
    key: { id: "vo_img_1", remoteJid: "123@lid" },
    message: {
      viewOnceMessageV2: {
        message: {
          imageMessage: {
            mimetype: "image/jpeg",
            mediaKey: realKey,
            directPath: "/v/t62.7118-24/sample.enc",
            caption: "Secret pic",
          },
        },
      },
    },
  } as any);
  assert.ok(voImage);
  assert.strictEqual(voImage.mediaType, "image");
  assert.strictEqual(voImage.caption, "Secret pic");
  assert.strictEqual(ViewOnceHandler.hasDecryptableMedia(voImage.rawMedia), true);

  // 2. Nested ephemeralMessage -> viewOnceMessageV2Extension -> audioMessage
  const voAudio = ViewOnceHandler.extractViewOnce({
    key: { id: "vo_aud_1", remoteJid: "123@lid" },
    message: {
      ephemeralMessage: {
        message: {
          viewOnceMessageV2Extension: {
            message: {
              audioMessage: {
                mimetype: "audio/ogg; codecs=opus",
                mediaKey: new Uint8Array(realKey),
                url: "https://mmg.whatsapp.net/sample",
                ptt: true,
              },
            },
          },
        },
      },
    },
  } as any);
  assert.ok(voAudio);
  assert.strictEqual(voAudio.mediaType, "audio");
  assert.strictEqual(ViewOnceHandler.hasDecryptableMedia(voAudio.rawMedia), true);

  // 3. Stripped quoted View-Once (no mediaKey, no directPath/url) MUST be rejected by hasDecryptableMedia
  const strippedQuoted = ViewOnceHandler.extractQuotedMedia({
    imageMessage: {
      mimetype: "image/jpeg",
      viewOnce: true,
    },
  });
  assert.ok(strippedQuoted);
  assert.strictEqual(ViewOnceHandler.hasDecryptableMedia(strippedQuoted.rawMedia), false);

  // 4. Plain JSON-serialized numeric-key object mediaKey is restored to a real Buffer
  const numericKeyObj: Record<string, number> = {};
  for (let i = 0; i < 32; i++) numericKeyObj[String(i)] = i + 1;
  const restored = ViewOnceHandler.normalizeMediaObject({
    mediaKey: numericKeyObj,
    directPath: "/v/test.enc",
  });
  assert.ok(Buffer.isBuffer(restored.mediaKey));
  assert.strictEqual(restored.mediaKey.length, 32);
  assert.strictEqual(ViewOnceHandler.hasDecryptableMedia(restored), true);
});

test("ViewOnceHandler.deliverViewOnceToPrivate saves to Dashboard Vault AND delivers to personal DM", async () => {
  const testId = `vo_deliver_test_${Date.now()}`;
  const testOwner = "2340000000099";
  const sentMessages: Array<{ jid: string; payload: any }> = [];

  const mockSock: any = {
    user: { id: `${testOwner}:35@s.whatsapp.net`, lid: "210458011262992:35@lid" },
    sendMessage: async (jid: string, payload: any) => {
      sentMessages.push({ jid, payload });
      return { key: { id: `sent_${Date.now()}` }, message: { imageMessage: {} } };
    },
  };

  const sampleJpeg = Buffer.from("ffd8ffe000104a4649460001", "hex");
  const ok = await ViewOnceHandler.deliverViewOnceToPrivate(
    mockSock,
    {
      id: testId,
      senderJid: "223862822289621@lid",
      fromChatJid: "223862822289621@lid",
      timestamp: Date.now(),
      messagePayload: { key: { id: testId }, message: { imageMessage: {} } },
      mediaType: "image",
      caption: "Verified delivery",
      mediaBuffer: sampleJpeg,
    }
  );

  assert.strictEqual(ok, true);
  assert.strictEqual(sentMessages.length, 1);
  assert.strictEqual(sentMessages[0].jid, `${testOwner}@s.whatsapp.net`);
  assert.ok(Buffer.isBuffer(sentMessages[0].payload.image));

  const savedInDashboard = FirebaseBotService.getSavedViewOnce(testOwner).find((v) => v.id === testId);
  assert.ok(savedInDashboard, "View-Once must appear in Dashboard Saved View-Once Vault");
  assert.strictEqual(savedInDashboard.mediaBase64, sampleJpeg.toString("base64"));

  // Clean up test artifact from MediaCache
  MediaCache.deleteViewOnce(testId);
});

test("sanitizeBloatedSignalSessions trims bloated closed chains while preserving open session", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "signal_trim_test_"));
  try {
    const sessions: Record<string, any> = {
      open_key: { indexInfo: { closed: -1, used: 99999 } },
    };
    for (let i = 0; i < 41; i++) {
      sessions[`closed_${i}`] = { indexInfo: { closed: 1000 + i, used: 1000 + i } };
    }
    const filePath = path.join(tmpDir, "session-210458011262992.0.json");
    fs.writeFileSync(filePath, JSON.stringify({ _sessions: sessions, version: "v1" }));

    const trimmed = sanitizeBloatedSignalSessions(tmpDir);
    assert.strictEqual(trimmed, 1);

    const after = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const keys = Object.keys(after._sessions);
    assert.strictEqual(keys.length, 4); // 1 open + 3 most recent closed
    assert.ok(after._sessions.open_key, "Open session must be preserved");
    assert.ok(after._sessions.closed_40, "Most recent closed session must be preserved");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
