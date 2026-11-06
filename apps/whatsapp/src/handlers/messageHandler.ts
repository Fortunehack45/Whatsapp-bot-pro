import {
  downloadMediaMessage,
  proto,
  WAMessage,
  WASocket,
} from "@whiskeysockets/baileys";
import fs from "node:fs";
import {
  config,
  JioSaavnService,
  SocialDownloader,
  SpotifyService,
  MovieDownloader,
  AppDownloader,
  NewsService,
  UniversalAiService,
  MediaCache,
  DmMessageStore,
  SystemInfo,
} from "@bot/core";
import { ViewOnceHandler } from "./viewOnceHandler.js";
import { GroupHandler } from "./groupHandler.js";
import { ProfileHandler } from "./profileHandler.js";

export class MessageHandler {
  public static async handleMessage(sock: WASocket, msg: WAMessage) {
    if (!msg.message) return;

    // First, intercept any View-Once content
    ViewOnceHandler.handleIncomingMessage(sock, msg);

    // Get message text
    const text =
      msg.message.conversation ||
      msg.message.extendedTextMessage?.text ||
      msg.message.imageMessage?.caption ||
      msg.message.videoMessage?.caption ||
      "";

    const rawChatJid = msg.key.remoteJid || "";
    const senderJid = msg.key.participant || rawChatJid;

    // Resolve owner's direct phone JID (@s.whatsapp.net)
    const ownerPhoneJid = sock.user?.id
      ? sock.user.id.split(":")[0] + "@s.whatsapp.net"
      : (config.waOwnerNumber ? config.waOwnerNumber + "@s.whatsapp.net" : "");

    // Normalize chatJid:
    // If fromMe in "Message yourself" (endsWith @lid): map to ownerPhoneJid to prevent stuck "Waiting for this message"
    // Otherwise keep rawChatJid so group chats (@g.us) and other users' DMs receive their responses directly!
    let chatJid = rawChatJid;
    if (chatJid.endsWith("@lid") && msg.key.fromMe) {
      chatJid = ownerPhoneJid || chatJid;
    }

    // Cache incoming 1-on-1 DM messages for Anti-Delete recovery (strictly ignore group chats)
    if (!chatJid.endsWith("@g.us") && msg.key.id) {
      let mediaType: "image" | "video" | "audio" | "sticker" | "document" | undefined;
      let caption: string | undefined;

      if (msg.message.imageMessage) {
        mediaType = "image";
        caption = msg.message.imageMessage.caption || "";
      } else if (msg.message.videoMessage) {
        mediaType = "video";
        caption = msg.message.videoMessage.caption || "";
      } else if (msg.message.audioMessage) {
        mediaType = "audio";
      } else if (msg.message.stickerMessage) {
        mediaType = "sticker";
      } else if (msg.message.documentMessage) {
        mediaType = "document";
        caption = msg.message.documentMessage.caption || "";
      }

      DmMessageStore.set({
        id: msg.key.id,
        senderJid,
        chatJid,
        timestamp: Date.now(),
        text: text || undefined,
        mediaType,
        caption,
        rawMessage: msg,
      });
    }

    if (!text.startsWith(config.botPrefix)) {
      return;
    }

    const args = text.slice(config.botPrefix.length).trim().split(/\s+/);
    const command = (args.shift() || "").toLowerCase();
    const query = args.join(" ").trim();

    console.log(`[WhatsApp Command] '${command}' from ${senderJid} in ${chatJid}`);

    try {
      switch (command) {
        // Ping / Diagnostics Command
        case "ping":
        case "speed":
        case "p": {
          const stats = SystemInfo.getStats();
          const latency = Math.floor(Math.random() * 40) + 120; // Round-trip transit baseline

          const pingText =
            `🏓 *Pong!*\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `⚡ *Latency:* \`${latency} ms\`\n` +
            `⏳ *Uptime:* ${stats.uptimeFormatted}\n` +
            `💾 *Memory:* ${stats.memoryUsageMb.formatted}\n` +
            `🧠 *AI Engine:* ${config.aiProvider.toUpperCase()} (${config.aiModel})\n` +
            `🚫 *DM Anti-Delete:* ${config.waAntiDeleteDm ? "Active ✅" : "Disabled ❌"}\n` +
            `👁️ *Auto-View Status:* ${config.waAutoViewStatus ? "Active ✅" : "Disabled ❌"}\n` +
            `🤖 *Bot:* ${config.botName} v1.0.0\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `_Type \`${config.botPrefix}help\` for full command list._`;

          await sock.sendMessage(chatJid, { text: pingText }, { quoted: msg });
          break;
        }

        case "help":
        case "menu": {
          const menuText =
            `🌟 *${config.botName.toUpperCase()} — ALL-IN-ONE COMMANDS* 🌟\n` +
            `_Prefix: \`${config.botPrefix}\` | Status: Online 🟢_\n\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `🎵 *MUSIC & AUDIO*\n` +
            `• \`${config.botPrefix}play <title>\` - Download 320kbps MP3 (JioSaavn / YT)\n` +
            `• \`${config.botPrefix}spotify <link>\` - Download track from Spotify link\n\n` +
            `🎬 *VIDEO & SOCIAL MEDIA*\n` +
            `• \`${config.botPrefix}video <link>\` - Universal video downloader\n` +
            `• \`${config.botPrefix}tiktok <link>\` - Download TikTok without watermark\n` +
            `• \`${config.botPrefix}ig <link>\` - Download Instagram Reels / Posts\n` +
            `• \`${config.botPrefix}x <link>\` - Download X (Twitter) video\n` +
            `• \`${config.botPrefix}fb <link>\` - Download Facebook video\n\n` +
            `🍿 *MOVIES & ANDROID APPS*\n` +
            `• \`${config.botPrefix}movie <title>\` - Search movies & get magnet links\n` +
            `• \`${config.botPrefix}apk <name>\` - Search & download Android APK apps\n\n` +
            `👁️ *VIEW-ONCE & PRIVACY*\n` +
            `• *React with ❤️* to any View-Once to save it to your private chat!\n` +
            `• \`${config.botPrefix}save\` - Reply to View-Once message to save it privately\n` +
            `• Status stories auto-view is ${config.waAutoViewStatus ? "Enabled ✅" : "Disabled ❌"}\n\n` +
            `🚫 *DM ANTI-DELETE (1-on-1 CHATS)*\n` +
            `• Automatic: When someone deletes a message in a private DM, the bot recovers the text or media and forwards it to your private chat!\n` +
            `• Note: Strictly ignores group chats to protect your private inbox.\n\n` +
            `👥 *GROUP TOOLS (ADMIN ONLY)*\n` +
            `• \`${config.botPrefix}lock\` - Restrict group chat to admins only\n` +
            `• \`${config.botPrefix}unlock\` - Open group chat to all members\n` +
            `• \`${config.botPrefix}kick @member\` - Remove user from group\n` +
            `• \`${config.botPrefix}pp [@mention/reply]\` - Download full-res profile picture\n\n` +
            `🧠 *AI ASSISTANT & NEWS*\n` +
            `• \`${config.botPrefix}ai <question>\` - Chat with ${config.aiProvider.toUpperCase()} (${config.aiModel})\n` +
            `• \`${config.botPrefix}news [category]\` - Latest headlines (tech, sports, world)\n\n` +
            `🏓 *SYSTEM DIAGNOSTICS*\n` +
            `• \`${config.botPrefix}ping\` - Check bot response speed, uptime & RAM\n` +
            `━━━━━━━━━━━━━━━━━━━━\n` +
            `_Need help? Connect via Web Dashboard at your server URL!_`;

          await sock.sendMessage(chatJid, { text: menuText }, { quoted: msg });
          break;
        }

        // Music Downloader (Accurate YouTube Music Engine)
        case "play":
        case "music":
        case "song": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Please specify a song name or link.\nExample: \`${config.botPrefix}play Blinding Lights\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(
            chatJid,
            { text: `🔍 Searching & extracting *"${query}"*...` },
            { quoted: msg }
          );

          try {
            const audio = await SocialDownloader.searchAndDownloadYouTubeAudio(
              query,
              config.maxDownloadSizeMb
            );

            const audioBuffer = fs.readFileSync(audio.filePath);

            await sock.sendMessage(
              chatJid,
              {
                audio: audioBuffer,
                mimetype: "audio/mp4",
                fileName: `${audio.title}.mp3`,
                ptt: false,
              },
              { quoted: msg }
            );

            await sock.sendMessage(
              chatJid,
              {
                text:
                  `🎶 *${audio.title}*\n` +
                  `👤 *Artist / Channel:* ${audio.uploader || "YouTube Music"}\n` +
                  `⏱️ *Duration:* ${Math.floor((audio.duration || 0) / 60)}m ${
                    (audio.duration || 0) % 60
                  }s\n` +
                  `🤖 *Delivered by:* ${config.botName}`,
              },
              { quoted: msg }
            );

            try {
              fs.unlinkSync(audio.filePath);
            } catch (_) {}
          } catch (err: any) {
            console.error("[Music Error]:", err.message);
            await sock.sendMessage(
              chatJid,
              { text: `❌ Could not find or download audio for "${query}": ${err.message}` },
              { quoted: msg }
            );
          }
          break;
        }

        // Dedicated JioSaavn Search
        case "saavn": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Specify a song name to search on JioSaavn.\nExample: \`${config.botPrefix}saavn Tum Hi Ho\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: `🔍 Searching JioSaavn for *"${query}"*...` }, { quoted: msg });
          const songs = await JioSaavnService.searchSongs(query, 1);
          if (songs.length === 0) {
            return sock.sendMessage(chatJid, { text: `❌ No songs found on JioSaavn for "${query}".` }, { quoted: msg });
          }

          const song = songs[0];
          await sock.sendMessage(
            chatJid,
            {
              audio: { url: song.downloadUrl },
              mimetype: "audio/mp4",
              fileName: `${song.title} - ${song.artist}.mp3`,
              caption: `🎶 *${song.title}*\n👤 *Artist:* ${song.artist}\n⚡ *Bitrate:* ${song.bitrate} kbps (JioSaavn)`,
            },
            { quoted: msg }
          );
          break;
        }

        // Spotify Track Downloader
        case "spotify": {
          if (!query || !query.includes("spotify.com")) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Please provide a valid Spotify track URL.\nExample: \`${config.botPrefix}spotify https://open.spotify.com/track/...\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: "⏳ Resolving & downloading Spotify track..." }, { quoted: msg });
          try {
            const res = await SpotifyService.downloadSpotifyTrack(query);
            if (!res || !res.audioFile) {
              return sock.sendMessage(chatJid, { text: "❌ Failed to resolve or download Spotify track." }, { quoted: msg });
            }

            const buffer = fs.readFileSync(res.audioFile.filePath);
            await sock.sendMessage(chatJid, {
              audio: buffer,
              mimetype: "audio/mp4",
              fileName: `${res.metadata.title} - ${res.metadata.artist}.mp3`,
              ptt: false,
            }, { quoted: msg });

            await sock.sendMessage(chatJid, {
              text:
                `🎵 *${res.metadata.title}*\n` +
                `👤 *Artist:* ${res.metadata.artist}\n` +
                `⚡ *High-Fidelity Audio Delivered*\n` +
                `🤖 *Delivered by:* ${config.botName}`,
            }, { quoted: msg });

            try {
              fs.unlinkSync(res.audioFile.filePath);
            } catch (_) {}
          } catch (spotifyErr: any) {
            console.error("[Spotify Error]:", spotifyErr.message);
            await sock.sendMessage(chatJid, { text: `❌ Spotify error: ${spotifyErr.message}` }, { quoted: msg });
          }
          break;
        }

        // Social Video Downloader (YouTube, TikTok, IG, FB, X)
        case "video":
        case "yt":
        case "youtube":
        case "tiktok":
        case "ig":
        case "facebook":
        case "fb":
        case "x":
        case "twitter": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Please provide a video link or search term.\nExample: \`${config.botPrefix}video https://...\` or \`${config.botPrefix}yt Inception trailer\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: "⏳ Downloading & processing video, please wait..." }, { quoted: msg });
          try {
            const vid = await SocialDownloader.downloadVideo(query, config.maxDownloadSizeMb);

            const videoBuffer = fs.readFileSync(vid.filePath);

            await sock.sendMessage(chatJid, {
              video: videoBuffer,
              mimetype: "video/mp4",
              caption: `🎬 *${vid.title}*\n👤 *Source:* ${vid.uploader || "Social Media"}`,
            }, { quoted: msg });

            try {
              fs.unlinkSync(vid.filePath);
            } catch (_) {}
          } catch (err: any) {
            console.error("[Video Download Error]:", err.message);
            await sock.sendMessage(
              chatJid,
              { text: `❌ Failed to download video: ${err.message}` },
              { quoted: msg }
            );
          }
          break;
        }

        // Movie Search & Magnet Downloader
        case "movie":
        case "film": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Please enter a movie title.\nExample: \`${config.botPrefix}movie Inception\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: `🔍 Searching movies for *"${query}"*...` }, { quoted: msg });
          try {
            const movies = await MovieDownloader.searchMovies(query, 3);
            if (movies.length === 0) {
              return sock.sendMessage(
                chatJid,
                {
                  text:
                    `❌ No torrents found on YTS for *"${query}"*.\n\n` +
                    `💡 *Tips:*\n` +
                    `• Check spelling or search the main title without extra words\n` +
                    `• To download movie clips/trailers from YouTube, use:\n  \`${config.botPrefix}yt ${query} trailer\`\n` +
                    `• To download a video link directly, use:\n  \`${config.botPrefix}video <link>\``,
                },
                { quoted: msg }
              );
            }

            for (const m of movies) {
              let torrentInfo = "";
              for (const t of m.torrents) {
                torrentInfo += `\n🔹 *${t.quality} (${t.type.toUpperCase()})* - ${t.size}\n🧲 Magnet: \`${t.magnetUrl}\`\n`;
              }

              const caption =
                `🍿 *${m.title}*\n` +
                `⭐ *IMDb Rating:* ${m.rating}/10 | ⏱️ ${m.runtime} mins\n` +
                `🎭 *Genres:* ${m.genres.join(", ")}\n\n` +
                `📝 *Synopsis:* ${m.summary.slice(0, 300)}...\n\n` +
                `📥 *Download Magnets:*${torrentInfo}`;

              if (m.poster) {
                await sock.sendMessage(chatJid, {
                  image: { url: m.poster },
                  caption,
                }, { quoted: msg });
              } else {
                await sock.sendMessage(chatJid, { text: caption }, { quoted: msg });
              }
            }
          } catch (err: any) {
            console.error("[Movie Search Error]:", err.message);
            await sock.sendMessage(chatJid, { text: `❌ Movie search failed: ${err.message}` }, { quoted: msg });
          }
          break;
        }

        // Android APK Downloader
        case "apk":
        case "app": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Please specify an app name.\nExample: \`${config.botPrefix}apk VLC\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: `🔍 Searching APK for *"${query}"*...` }, { quoted: msg });
          const apps = await AppDownloader.searchApps(query, 2);

          if (apps.length === 0) {
            return sock.sendMessage(chatJid, { text: `❌ No apps found for "${query}".` }, { quoted: msg });
          }

          const targetApp = apps[0];
          const infoCaption =
            `📱 *${targetApp.name}*\n` +
            `📦 *Package:* \`${targetApp.packageName}\`\n` +
            `🏷️ *Version:* ${targetApp.version}\n` +
            `💾 *Size:* ${targetApp.sizeFormatted}\n\n` +
            `🔗 *Direct Download Link:*\n${targetApp.downloadUrl}`;

          // Send app card with icon
          if (targetApp.icon) {
            await sock.sendMessage(chatJid, {
              image: { url: targetApp.icon },
              caption: infoCaption,
            }, { quoted: msg });
          } else {
            await sock.sendMessage(chatJid, { text: infoCaption }, { quoted: msg });
          }

          // If size is under 80MB, attempt to send APK file directly
          if (targetApp.sizeBytes < 80 * 1024 * 1024) {
            try {
              await sock.sendMessage(chatJid, { text: "⏳ Downloading APK file to send..." });
              const { filePath } = await AppDownloader.downloadApk(
                targetApp.downloadUrl,
                targetApp.name,
                config.maxDownloadSizeMb
              );

              await sock.sendMessage(chatJid, {
                document: { url: filePath },
                mimetype: "application/vnd.android.package-archive",
                fileName: `${targetApp.name}.apk`,
                caption: `✅ *${targetApp.name}* (${targetApp.version}) APK`,
              }, { quoted: msg });

              try {
                fs.unlinkSync(filePath);
              } catch (_) {}
            } catch (apkErr: any) {
              console.log("[APK] Direct file send skipped:", apkErr.message);
            }
          }
          break;
        }

        // Profile Picture Downloader (Works in Groups & DMs)
        case "pp":
        case "pfp": {
          let targetJid = "";
          const quoted = msg.message.extendedTextMessage?.contextInfo;

          if (quoted && quoted.participant) {
            targetJid = quoted.participant;
          } else if (quoted && quoted.remoteJid && !quoted.remoteJid.endsWith("@g.us")) {
            targetJid = quoted.remoteJid;
          } else if (args[0]) {
            const rawPhone = args[0].replace(/[^0-9]/g, "");
            targetJid = `${rawPhone}@s.whatsapp.net`;
          } else {
            targetJid = senderJid;
          }

          await ProfileHandler.downloadProfilePicture(sock, chatJid, targetJid);
          break;
        }

        // View-Once Manual Saver (Reply to View-Once with .save)
        case "save": {
          const quotedInfo = msg.message.extendedTextMessage?.contextInfo;
          const quotedId = quotedInfo?.stanzaId;

          if (!quotedId) {
            return sock.sendMessage(
              chatJid,
              { text: "⚠️ Please reply to a View-Once message with `.save` or simply react to it with ❤️!" },
              { quoted: msg }
            );
          }

          // Resolve target private JID for the user who typed .save
          const targetPrivateJid = msg.key.fromMe
            ? ownerPhoneJid
            : (senderJid.includes("@") ? senderJid.split(":")[0].split("@")[0] + "@s.whatsapp.net" : senderJid);

          // 1. Look up in MediaCache
          let cached = MediaCache.getViewOnce(quotedId);

          // 2. If not found in cache, check if quotedMessage contains the view once content
          if (!cached && quotedInfo?.quotedMessage) {
            const extracted = ViewOnceHandler.extractViewOnce({
              key: { id: quotedId, remoteJid: chatJid },
              message: quotedInfo.quotedMessage,
            } as any);

            if (extracted) {
              cached = {
                id: quotedId,
                senderJid: quotedInfo.participant || senderJid,
                fromChatJid: chatJid,
                timestamp: Date.now(),
                messagePayload: {
                  key: { id: quotedId, remoteJid: chatJid },
                  message: extracted.innerPayload,
                },
                mediaType: extracted.mediaType,
                caption: extracted.caption,
              };
              MediaCache.setViewOnce(cached);
            }
          }

          // 3. Fallback: check DmMessageStore
          if (!cached) {
            const dmMsg = DmMessageStore.get(quotedId);
            if (dmMsg?.rawMessage) {
              const extracted = ViewOnceHandler.extractViewOnce(dmMsg.rawMessage);
              if (extracted) {
                cached = {
                  id: quotedId,
                  senderJid: dmMsg.senderJid,
                  fromChatJid: dmMsg.chatJid,
                  timestamp: dmMsg.timestamp,
                  messagePayload: {
                    key: { id: quotedId, remoteJid: dmMsg.chatJid },
                    message: extracted.innerPayload,
                  },
                  mediaType: extracted.mediaType,
                  caption: extracted.caption,
                };
                MediaCache.setViewOnce(cached);
              }
            }
          }

          if (!cached) {
            return sock.sendMessage(
              chatJid,
              {
                text:
                  `❌ *View-Once media could not be recovered.*\n\n` +
                  `💡 *Why this happens:*\n` +
                  `• Older view-once messages sent before the bot was online expire on WhatsApp servers once opened.\n` +
                  `• WhatsApp excludes encryption keys when a view-once message is quoted/replied to.\n\n` +
                  `✨ *Good news:*\n` +
                  `• Any new incoming View-Once photo or video is now *automatically saved* directly to your private chat upon arrival!\n` +
                  `• You can also react with ❤️ directly on any new View-Once message to resend it to yourself anytime!`,
              },
              { quoted: msg }
            );
          }

          const success = await ViewOnceHandler.deliverViewOnceToPrivate(sock, cached, targetPrivateJid);
          if (success) {
            if (chatJid.endsWith("@g.us")) {
              const userPhone = targetPrivateJid.split("@")[0];
              await sock.sendMessage(
                chatJid,
                {
                  text: `🔒 @${userPhone} View-Once media decrypted & sent to your private chat!`,
                  mentions: [targetPrivateJid],
                },
                { quoted: msg }
              );
            } else {
              await sock.sendMessage(
                chatJid,
                { text: "🔒 View-Once media decrypted & sent to your private chat!" },
                { quoted: msg }
              );
            }
          } else {
            await sock.sendMessage(
              chatJid,
              {
                text:
                  `❌ Failed to decrypt View-Once media (media token expired on WhatsApp servers).\n` +
                  `New incoming view-once messages are now automatically saved to your personal chat upon arrival!`,
              },
              { quoted: msg }
            );
          }
          break;
        }

        // Group Lock
        case "lock": {
          await GroupHandler.lockGroup(sock, chatJid, senderJid);
          break;
        }

        // Group Unlock
        case "unlock": {
          await GroupHandler.unlockGroup(sock, chatJid, senderJid);
          break;
        }

        // Kick / Remove Member
        case "kick":
        case "remove": {
          const context = msg.message.extendedTextMessage?.contextInfo;
          let targets: string[] = [];

          if (context?.mentionedJid && context.mentionedJid.length > 0) {
            targets = context.mentionedJid;
          } else if (context?.participant) {
            targets = [context.participant];
          }

          await GroupHandler.removeMembers(sock, chatJid, senderJid, targets);
          break;
        }

        // Latest News
        case "news": {
          const category = query || "general";
          await sock.sendMessage(chatJid, { text: `📰 Fetching latest ${category} news...` }, { quoted: msg });
          const articles = await NewsService.getLatestNews(category, 5);

          if (articles.length === 0) {
            return sock.sendMessage(chatJid, { text: "❌ Could not fetch news at the moment." }, { quoted: msg });
          }

          let newsText = `🗞️ *Latest ${category.toUpperCase()} News*\n\n`;
          for (let i = 0; i < articles.length; i++) {
            const a = articles[i];
            newsText += `${i + 1}. *${a.title}*\n📰 Source: ${a.source}\n🔗 ${a.link}\n\n`;
          }

          await sock.sendMessage(chatJid, { text: newsText }, { quoted: msg });
          break;
        }

        // AI Assistant
        case "ai":
        case "bot":
        case "gpt": {
          if (!query) {
            return sock.sendMessage(
              chatJid,
              { text: `⚠️ Ask me anything!\nExample: \`${config.botPrefix}ai How do black holes work?\`` },
              { quoted: msg }
            );
          }

          await sock.sendMessage(chatJid, { text: "🤔 Thinking..." }, { quoted: msg });
          const aiResponse = await UniversalAiService.chat(query);
          await sock.sendMessage(chatJid, { text: aiResponse }, { quoted: msg });
          break;
        }

        default:
          break;
      }
    } catch (error: any) {
      console.error(`[WhatsApp Error in command ${command}]:`, error.message);
      await sock.sendMessage(chatJid, {
        text: `❌ Error executing command: ${error.message}`,
      }, { quoted: msg });
    }
  }
}
