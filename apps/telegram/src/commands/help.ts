import { Composer, InlineKeyboard } from "grammy";
import { config, buildWelcomeMessage } from "@bot/core";

export const helpComposer = new Composer();

function getMainMenuKeyboard() {
  return new InlineKeyboard()
    .text("🎵 Music", "help_music")
    .text("🎬 Video", "help_video")
    .row()
    .text("🍿 Movies", "help_movies")
    .text("📱 Apps", "help_apps")
    .row()
    .text("🗞️ News", "help_news")
    .text("🧠 AI Mode", "help_ai")
    .row()
    .text("🏓 Diagnostics & Ping", "help_diag")
    .text("📋 All Commands", "help_all");
}

function getBackKeyboard() {
  return new InlineKeyboard().text("« Back to Menu", "help_main");
}

helpComposer.command("start", async (ctx) => {
  const welcomeText = buildWelcomeMessage(ctx.from?.first_name, "/");
  await ctx.reply(welcomeText, {
    reply_markup: getMainMenuKeyboard(),
    parse_mode: "Markdown",
  });
});

helpComposer.command("help", async (ctx) => {
  const welcomeText =
    `👋 Hello, *${ctx.from?.first_name || "there"}*!\n\n` +
    `Welcome to *${config.botName}* — your all-in-one downloader, media, and assistant bot!\n\n` +
    `⚡ *Available Capabilities:*\n` +
    `• 🎵 *Music:* 320kbps MP3s (Vibra Music engine) & Spotify\n` +
    `• 🎬 *Videos:* YouTube, TikTok (no watermark), Reels, X, FB\n` +
    `• 🍿 *Movies:* Movie search, IMDb info & magnet links\n` +
    `• 📱 *Apps:* Android APK search & direct file downloads\n` +
    `• 🗞️ *News:* Real-time headlines across topics\n` +
    `• 🧠 *AI Assistant:* Powered by ${config.aiProvider.toUpperCase()} (${config.aiModel})\n` +
    `• 🏓 *Diagnostics:* Latency, uptime & server memory\n\n` +
    `Tap any category below to view commands!`;

  await ctx.reply(welcomeText, {
    reply_markup: getMainMenuKeyboard(),
    parse_mode: "Markdown",
  });
});

helpComposer.callbackQuery("help_main", async (ctx) => {
  await ctx.answerCallbackQuery();
  const welcomeText =
    `👋 *${config.botName} Commands Directory*\n\n` +
    `Select a category below to explore syntax, features, and examples:`;

  await ctx.editMessageText(welcomeText, {
    reply_markup: getMainMenuKeyboard(),
    parse_mode: "Markdown",
  });
});

helpComposer.callbackQuery("help_music", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🎵 *Music Commands*\n\n` +
      `• \`/music <song title>\` - Search & download 320kbps MP3\n` +
      `• \`/spotify <track link>\` - Download audio from Spotify link\n\n` +
      `*Examples:*\n` +
      `\`/music As It Was\`\n` +
      `\`/spotify https://open.spotify.com/track/...\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_video", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🎬 *Video & Social Commands*\n\n` +
      `• \`/dl <link>\` - Universal video downloader\n` +
      `• Supports YouTube, TikTok (no watermark), Instagram Reels, Facebook, X (Twitter)\n\n` +
      `*Example:*\n` +
      `\`/dl https://www.tiktok.com/@.../video/...\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_movies", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🍿 *Movie Commands*\n\n` +
      `• \`/movie <title>\` - Search movies & get ratings, synopsis, and magnet links\n\n` +
      `*Example:*\n` +
      `\`/movie Oppenheimer\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_apps", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `📱 *Android APK Commands*\n\n` +
      `• \`/apk <app name>\` - Search & download Android APK apps directly\n\n` +
      `*Example:*\n` +
      `\`/apk Spotify\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_news", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🗞️ *News Commands*\n\n` +
      `• \`/news\` - Top general headlines\n` +
      `• \`/news tech\` - Technology news\n` +
      `• \`/news sports\` - Sports news\n` +
      `• \`/news world\` - International news`,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_ai", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🧠 *AI Mode Commands*\n\n` +
      `• \`/ai <question or prompt>\` - Chat with ${config.aiProvider.toUpperCase()} (${config.aiModel})\n\n` +
      `*Example:*\n` +
      `\`/ai How does quantum computing work?\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

helpComposer.callbackQuery("help_diag", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(
    `🏓 *Diagnostics Commands*\n\n` +
      `• \`/ping\` - Check Telegram API latency, server uptime, and RAM consumption.\n` +
      `• \`/speed\` - Alias for ping.\n\n` +
      `*Example:*\n` +
      `\`/ping\``,
    {
      reply_markup: getBackKeyboard(),
      parse_mode: "Markdown",
    }
  );
});

const ALL_COMMANDS_TEXT =
  `📋 *${config.botName} — Complete Commands Reference*\n\n` +
  `🎵 *Music:*\n` +
  `• \`/music <title>\` - 320kbps MP3 (JioSaavn / YT)\n` +
  `• \`/spotify <url>\` - Download from Spotify link\n\n` +
  `🎬 *Video:*\n` +
  `• \`/dl <url>\` - Download TikTok, YouTube, IG, FB, X video\n\n` +
  `🍿 *Movies:*\n` +
  `• \`/movie <title>\` - Movie search, rating & magnet links\n\n` +
  `📱 *Apps:*\n` +
  `• \`/apk <name>\` - Search & download Android APKs\n\n` +
  `🗞️ *News:*\n` +
  `• \`/news [category]\` - Latest news headlines\n\n` +
  `🧠 *AI:*\n` +
  `• \`/ai <prompt>\` - Chat with Grok / OpenRouter AI\n\n` +
  `🏓 *Diagnostics:*\n` +
  `• \`/ping\` - Latency, server uptime & RAM status\n`;

helpComposer.callbackQuery("help_all", async (ctx) => {
  await ctx.answerCallbackQuery();
  await ctx.editMessageText(ALL_COMMANDS_TEXT, {
    reply_markup: getBackKeyboard(),
    parse_mode: "Markdown",
  });
});

helpComposer.command("commands", async (ctx) => {
  await ctx.reply(ALL_COMMANDS_TEXT, { parse_mode: "Markdown" });
});
