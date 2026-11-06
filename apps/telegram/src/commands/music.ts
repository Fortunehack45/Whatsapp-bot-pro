import { Composer, InputFile } from "grammy";
import fs from "node:fs";
import {
  JioSaavnService,
  SocialDownloader,
  SpotifyService,
  config,
} from "@bot/core";

export const musicComposer = new Composer();

// /music <query> or /song <query>
musicComposer.command(["music", "song", "play"], async (ctx) => {
  const query = ctx.match.trim();
  if (!query) {
    return ctx.reply(
      `🎵 *Music Downloader*\n\nUsage: \`/music <song title or artist>\`\nExample: \`/music Blinding Lights\``,
      { parse_mode: "Markdown" }
    );
  }

  const statusMsg = await ctx.reply(`🔍 Searching music for *"${query}"*...`, {
    parse_mode: "Markdown",
  });

  try {
    // 1. YouTube Music primary search (exact song match)
    await ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `⚡ Extracting audio: *"${query}"*...`,
      { parse_mode: "Markdown" }
    );

    const audio = await SocialDownloader.searchAndDownloadYouTubeAudio(
      query,
      config.maxDownloadSizeMb
    );

    await ctx.replyWithAudio(new InputFile(audio.filePath), {
      title: audio.title,
      performer: audio.uploader,
      duration: audio.duration,
      caption: `🎶 *${audio.title}*\n👤 *Artist / Channel:* ${audio.uploader || "YouTube Music"}\n🤖 *Delivered by:* ${config.botName}`,
      parse_mode: "Markdown",
    });

    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);
    try {
      fs.unlinkSync(audio.filePath);
    } catch (_) {}
  } catch (error: any) {
    console.error("[Telegram Music Error]:", error.message);

    // Fallback to JioSaavn
    try {
      const songs = await JioSaavnService.searchSongs(query, 1);
      if (songs.length > 0) {
        const song = songs[0];
        await ctx.replyWithAudio(new InputFile(new URL(song.downloadUrl)), {
          title: song.title,
          performer: song.artist,
          duration: song.duration,
          caption: `🎶 *${song.title}* - ${song.artist}`,
          parse_mode: "Markdown",
        });
        await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);
        return;
      }
    } catch (_) {}

    await ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `❌ Failed to download music: ${error.message}`
    );
  }
});

// /spotify <url>
musicComposer.command("spotify", async (ctx) => {
  const url = ctx.match.trim();
  if (!url || !url.includes("spotify.com")) {
    return ctx.reply(
      `🟢 *Spotify Downloader*\n\nUsage: \`/spotify <track link>\`\nExample: \`/spotify https://open.spotify.com/track/...\``,
      { parse_mode: "Markdown" }
    );
  }

  const statusMsg = await ctx.reply("⏳ Resolving Spotify track...", {
    parse_mode: "Markdown",
  });

  try {
    const res = await SpotifyService.downloadSpotifyTrack(url);
    if (!res) {
      return ctx.api.editMessageText(
        ctx.chat.id,
        statusMsg.message_id,
        "❌ Failed to resolve Spotify track."
      );
    }

    if (res.saavnMatch) {
      await ctx.replyWithAudio(new InputFile(new URL(res.saavnMatch.downloadUrl)), {
        title: res.saavnMatch.title,
        performer: res.saavnMatch.artist,
        duration: res.saavnMatch.duration,
        thumbnail: res.metadata.thumbnail
          ? new InputFile(new URL(res.metadata.thumbnail))
          : undefined,
        caption: `🎵 *${res.saavnMatch.title}* - ${res.saavnMatch.artist}\n⚡ 320kbps Audio`,
        parse_mode: "Markdown",
      });
    } else if (res.audioFile) {
      await ctx.replyWithAudio(new InputFile(res.audioFile.filePath), {
        title: res.audioFile.title,
        caption: `🎵 *${res.audioFile.title}*`,
        parse_mode: "Markdown",
      });
      try {
        fs.unlinkSync(res.audioFile.filePath);
      } catch (_) {}
    }

    await ctx.api.deleteMessage(ctx.chat.id, statusMsg.message_id);
  } catch (error: any) {
    ctx.api.editMessageText(
      ctx.chat.id,
      statusMsg.message_id,
      `❌ Error: ${error.message}`
    );
  }
});
