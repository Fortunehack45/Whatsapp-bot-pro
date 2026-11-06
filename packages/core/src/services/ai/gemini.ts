import { GoogleGenAI } from "@google/genai";
import { config } from "../../config/index.js";

export class AiService {
  private static client: GoogleGenAI | null = null;

  private static getClient(): GoogleGenAI | null {
    if (!config.geminiApiKey) {
      return null;
    }
    if (!this.client) {
      this.client = new GoogleGenAI({ apiKey: config.geminiApiKey });
    }
    return this.client;
  }

  /**
   * Ask the AI a question or have a conversation
   */
  public static async chat(
    prompt: string,
    context?: string
  ): Promise<string> {
    const client = this.getClient();
    if (!client) {
      return (
        "🤖 *AI Mode is not configured yet.*\n\n" +
        "To enable AI mode, please set `GEMINI_API_KEY` in your `.env` file.\n" +
        "You can get a free API key at: https://aistudio.google.com/"
      );
    }

    try {
      const fullPrompt = context
        ? `Context / Previous conversation:\n${context}\n\nUser: ${prompt}`
        : prompt;

      const response = await client.models.generateContent({
        model: "gemini-2.5-flash",
        contents: fullPrompt,
      });

      return response.text || "I couldn't generate a response for that.";
    } catch (error: any) {
      console.error("[AiService] generateContent error:", error.message);
      return `❌ AI Error: ${error.message || "Failed to generate AI response."}`;
    }
  }
}
