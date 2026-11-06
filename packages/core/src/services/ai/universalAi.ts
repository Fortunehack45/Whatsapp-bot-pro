import axios from "axios";
import { config } from "../../config/index.js";
import { AiService } from "./gemini.js";

export class UniversalAiService {
  /**
   * Main chat function supporting OpenRouter, Grok (xAI), and Gemini
   */
  public static async chat(prompt: string, context?: string): Promise<string> {
    const provider = config.aiProvider;

    // If Gemini provider is explicitly selected
    if (provider === "gemini") {
      return AiService.chat(prompt, context);
    }

    // For Grok or OpenRouter
    if (!config.aiApiKey) {
      return (
        `🤖 *AI Mode is not configured yet.*\n\n` +
        `Current Provider: \`${provider}\`\n\n` +
        `To enable AI mode:\n` +
        `1. Get an API key from ${
          provider === "grok"
            ? "https://console.x.ai/"
            : "https://openrouter.ai/keys"
        }\n` +
        `2. Add it to your \`.env\` file: \`AI_API_KEY="your_key_here"\``
      );
    }

    try {
      const baseUrl =
        config.aiBaseUrl ||
        (provider === "grok"
          ? "https://api.x.ai/v1"
          : "https://openrouter.ai/api/v1");

      const endpoint = `${baseUrl.replace(/\/+$/, "")}/chat/completions`;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Authorization: `Bearer ${config.aiApiKey}`,
      };

      if (provider === "openrouter") {
        headers["HTTP-Referer"] = "https://github.com/omni-media-bot";
        headers["X-Title"] = config.botName;
      }

      const messages: any[] = [
        {
          role: "system",
          content: `You are ${config.botName}, a helpful, knowledgeable, and concise AI assistant in a messaging bot. Format responses nicely using clean text.`,
        },
      ];

      if (context) {
        messages.push({
          role: "user",
          content: `Previous context: ${context}`,
        });
      }

      messages.push({
        role: "user",
        content: prompt,
      });

      const response = await axios.post(
        endpoint,
        {
          model: config.aiModel,
          messages,
          temperature: 0.7,
        },
        {
          headers,
          timeout: 45000,
        }
      );

      const content =
        response.data?.choices?.[0]?.message?.content ||
        "I couldn't generate a response.";

      return content.trim();
    } catch (error: any) {
      console.error(
        `[UniversalAiService] Error with ${provider}:`,
        error.response?.data || error.message
      );

      const errorMsg =
        error.response?.data?.error?.message ||
        error.message ||
        "Failed to reach AI service.";

      return `❌ *AI Error (${provider}):* ${errorMsg}`;
    }
  }
}
