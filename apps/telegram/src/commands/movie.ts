import { Composer, InputFile } from "grammy";
import { MovieDownloader } from "@bot/core";

export const movieComposer = new Composer();

movieComposer.command(["movie", "film"], async (ctx) => {
  const query = ctx.match.trim();
  if (!query) {
    return ctx.reply(
      `🍿 *Movie Downloader*\n\nUsage: \`/movie <title>\`\nExample: \`/movie Interstellar\``,
      { parse_mode: "Markdown" }
    );
  }

  const statusMsg = await ctx.reply(`🔍 Searching movies for *"${query}"*...`, {
    parse_mode: "Markdown",
  });

  try {
    const movies = await MovieDownloader.searchMovies(query, 3);
    if (movies.length === 0) {
      return ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        `❌ No movies found for "${query}".`
      );
    }

    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);

    for (const m of movies) {
      let torrentInfo = "";
      for (const t of m.torrents) {
        torrentInfo += `\n🔹 *${t.quality} (${t.type.toUpperCase()})* - ${t.size}\n🧲 \`${t.magnetUrl}\`\n`;
      }

      const caption =
        `🍿 *${m.title}*\n` +
        `⭐ *Rating:* ${m.rating}/10 | ⏱️ ${m.runtime} mins\n` +
        `🎭 *Genres:* ${m.genres.join(", ")}\n\n` +
        `📝 *Synopsis:* ${m.summary.slice(0, 350)}...\n\n` +
        `📥 *Download Magnets (tap to copy):*${torrentInfo}`;

      if (m.poster) {
        await ctx.replyWithPhoto(new InputFile(new URL(m.poster)), {
          caption,
          parse_mode: "Markdown",
        });
      } else {
        await ctx.reply(caption, { parse_mode: "Markdown" });
      }
    }
  } catch (error: any) {
    console.error("[Telegram Movie Error]:", error.message);
    await ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `❌ Error: ${error.message}`
    );
  }
});
