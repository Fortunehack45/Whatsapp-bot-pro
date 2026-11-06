import dotenv from "dotenv";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load .env from workspace root and process cwd
dotenv.config({ path: path.resolve(__dirname, "../../../../.env") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

export interface AppConfig {
  botName: string;
  botPrefix: string;
  telegramToken: string;
  waAuthMethod: "pairing" | "qr";
  waPhoneNumber: string;
  waOwnerNumber: string;
  waAutoViewStatus: boolean;
  waAutoSaveViewOnce: boolean;
  waAntiDeleteDm: boolean;
  aiProvider: "openrouter" | "grok" | "gemini";
  aiApiKey: string;
  geminiApiKey: string;
  aiModel: string;
  aiBaseUrl: string;
  maxDownloadSizeMb: number;
}

export const config: AppConfig = {
  botName: process.env.BOT_NAME || "OmniBot",
  botPrefix: process.env.BOT_PREFIX || ".",
  telegramToken: process.env.TELEGRAM_BOT_TOKEN || "",
  waAuthMethod: (process.env.WA_AUTH_METHOD as "pairing" | "qr") || "pairing",
  waPhoneNumber: (process.env.WA_PHONE_NUMBER || "").replace(/\D/g, ""),
  waOwnerNumber: (process.env.WA_OWNER_NUMBER || "").replace(/\D/g, ""),
  waAutoViewStatus: process.env.WA_AUTO_VIEW_STATUS === "true",
  waAutoSaveViewOnce: process.env.WA_AUTO_SAVE_VIEW_ONCE !== "false", // enabled by default: auto-saves to user's personal chat
  waAntiDeleteDm: process.env.WA_ANTI_DELETE_DM !== "false", // enabled by default
  aiProvider:
    (process.env.AI_PROVIDER?.toLowerCase() as "openrouter" | "grok" | "gemini") ||
    "openrouter",
  aiApiKey:
    process.env.AI_API_KEY ||
    process.env.OPENROUTER_API_KEY ||
    process.env.GROK_API_KEY ||
    process.env.GEMINI_API_KEY ||
    "",
  geminiApiKey: process.env.GEMINI_API_KEY || process.env.AI_API_KEY || "",
  aiModel:
    process.env.AI_MODEL ||
    (process.env.AI_PROVIDER?.toLowerCase() === "grok"
      ? "grok-2-latest"
      : "x-ai/grok-2-1212"),
  aiBaseUrl: process.env.AI_BASE_URL || "",
  maxDownloadSizeMb: parseInt(process.env.MAX_DOWNLOAD_SIZE_MB || "100", 10),
};
