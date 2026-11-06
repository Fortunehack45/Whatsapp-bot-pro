import test from "node:test";
import assert from "node:assert";
import { DmMessageStore } from "../cache/dmMessageStore.js";
import { UniversalAiService } from "../services/ai/universalAi.js";
import { config } from "../config/index.js";

test("DmMessageStore caches 1-on-1 DM messages", () => {
  DmMessageStore.clear();

  const dmEntry = {
    id: "msg_dm_100",
    senderJid: "2348011111111@s.whatsapp.net",
    chatJid: "2348011111111@s.whatsapp.net",
    timestamp: Date.now(),
    text: "Secret confidential message",
    rawMessage: { conversation: "Secret confidential message" },
  };

  const stored = DmMessageStore.set(dmEntry);
  assert.strictEqual(stored, true);
  assert.strictEqual(DmMessageStore.has("msg_dm_100"), true);

  const retrieved = DmMessageStore.get("msg_dm_100");
  assert.ok(retrieved);
  assert.strictEqual(retrieved.text, "Secret confidential message");
  assert.strictEqual(retrieved.senderJid, "2348011111111@s.whatsapp.net");
});

test("DmMessageStore strictly rejects group chat messages", () => {
  DmMessageStore.clear();

  const groupEntry = {
    id: "msg_group_200",
    senderJid: "2348012222222@s.whatsapp.net",
    chatJid: "12036301234567890@g.us", // Group JID
    timestamp: Date.now(),
    text: "Group message that should NOT be cached for anti-delete",
    rawMessage: { conversation: "Group message" },
  };

  const stored = DmMessageStore.set(groupEntry);
  assert.strictEqual(stored, false);
  assert.strictEqual(DmMessageStore.has("msg_group_200"), false);
  assert.strictEqual(DmMessageStore.get("msg_group_200"), undefined);
});

test("UniversalAiService returns configuration guide if no API key is provided", async () => {
  // If no AI_API_KEY is configured, it should guide the user
  if (!config.aiApiKey) {
    const response = await UniversalAiService.chat("Hello AI");
    assert.ok(response.includes("AI Mode is not configured yet"));
  }
});
