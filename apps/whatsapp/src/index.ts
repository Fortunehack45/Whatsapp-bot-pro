import { WhatsAppClient } from "./client.js";

console.log("🚀 Starting WhatsApp Bot Service...");
const client = WhatsAppClient.getInstance();
client.start().catch((err) => {
  console.error("Fatal WhatsApp Bot Error:", err);
});

export { client };
