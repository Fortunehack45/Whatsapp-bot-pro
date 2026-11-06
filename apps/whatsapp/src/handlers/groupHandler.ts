import { WASocket, GroupMetadata } from "@whiskeysockets/baileys";
import { config } from "@bot/core";

export class GroupHandler {
  /**
   * Helper to verify if sender and bot are admins
   */
  public static async checkAdminPermissions(
    sock: WASocket,
    groupJid: string,
    senderJid: string
  ): Promise<{ isBotAdmin: boolean; isSenderAdmin: boolean; metadata?: GroupMetadata }> {
    try {
      const metadata = await sock.groupMetadata(groupJid);
      const botId = sock.user?.id ? sock.user.id.split(":")[0] + "@s.whatsapp.net" : "";

      let isBotAdmin = false;
      let isSenderAdmin = false;

      for (const participant of metadata.participants) {
        const pJid = participant.id;
        const isAdmin = participant.admin === "admin" || participant.admin === "superadmin";

        if (pJid.includes(botId.split("@")[0])) {
          isBotAdmin = isAdmin;
        }
        if (pJid.includes(senderJid.split("@")[0])) {
          isSenderAdmin = isAdmin;
        }
      }

      return { isBotAdmin, isSenderAdmin, metadata };
    } catch (err) {
      console.error("[GroupHandler] checkAdminPermissions error:", err);
      return { isBotAdmin: false, isSenderAdmin: false };
    }
  }

  /**
   * Lock group (only admins can send messages)
   */
  public static async lockGroup(
    sock: WASocket,
    groupJid: string,
    senderJid: string
  ) {
    if (!groupJid.endsWith("@g.us")) {
      return sock.sendMessage(groupJid, { text: "❌ This command can only be used in groups." });
    }

    const { isBotAdmin, isSenderAdmin } = await this.checkAdminPermissions(
      sock,
      groupJid,
      senderJid
    );

    if (!isSenderAdmin) {
      return sock.sendMessage(groupJid, {
        text: "🚫 *Access Denied:* Only group admins can lock this group.",
      });
    }

    if (!isBotAdmin) {
      return sock.sendMessage(groupJid, {
        text: `⚠️ *Permission Required:* Please make ${config.botName} an admin first.`,
      });
    }

    try {
      await sock.groupSettingUpdate(groupJid, "announcement");
      await sock.sendMessage(groupJid, {
        text: `🔒 *Group Locked by Admin*\nOnly administrators can now send messages in this group.`,
      });
    } catch (error: any) {
      await sock.sendMessage(groupJid, {
        text: `❌ Failed to lock group: ${error.message}`,
      });
    }
  }

  /**
   * Unlock group (all members can send messages)
   */
  public static async unlockGroup(
    sock: WASocket,
    groupJid: string,
    senderJid: string
  ) {
    if (!groupJid.endsWith("@g.us")) {
      return sock.sendMessage(groupJid, { text: "❌ This command can only be used in groups." });
    }

    const { isBotAdmin, isSenderAdmin } = await this.checkAdminPermissions(
      sock,
      groupJid,
      senderJid
    );

    if (!isSenderAdmin) {
      return sock.sendMessage(groupJid, {
        text: "🚫 *Access Denied:* Only group admins can unlock this group.",
      });
    }

    if (!isBotAdmin) {
      return sock.sendMessage(groupJid, {
        text: `⚠️ *Permission Required:* Please make ${config.botName} an admin first.`,
      });
    }

    try {
      await sock.groupSettingUpdate(groupJid, "not_announcement");
      await sock.sendMessage(groupJid, {
        text: `🔓 *Group Unlocked by Admin*\nAll participants can now send messages.`,
      });
    } catch (error: any) {
      await sock.sendMessage(groupJid, {
        text: `❌ Failed to unlock group: ${error.message}`,
      });
    }
  }

  /**
   * Remove / kick member(s) from group
   */
  public static async removeMembers(
    sock: WASocket,
    groupJid: string,
    senderJid: string,
    targetJids: string[]
  ) {
    if (!groupJid.endsWith("@g.us")) {
      return sock.sendMessage(groupJid, { text: "❌ This command can only be used in groups." });
    }

    if (targetJids.length === 0) {
      return sock.sendMessage(groupJid, {
        text: `⚠️ Please mention the user or reply to their message to remove them.\nExample: \`${config.botPrefix}kick @user\``,
      });
    }

    const { isBotAdmin, isSenderAdmin } = await this.checkAdminPermissions(
      sock,
      groupJid,
      senderJid
    );

    if (!isSenderAdmin) {
      return sock.sendMessage(groupJid, {
        text: "🚫 *Access Denied:* Only group admins can remove members.",
      });
    }

    if (!isBotAdmin) {
      return sock.sendMessage(groupJid, {
        text: `⚠️ *Permission Required:* Please make ${config.botName} an admin to remove members.`,
      });
    }

    try {
      await sock.groupParticipantsUpdate(groupJid, targetJids, "remove");
      const mentions = targetJids.map((j) => `@${j.split("@")[0]}`).join(" ");
      await sock.sendMessage(groupJid, {
        text: `👢 *Member(s) Removed:*\n${mentions}`,
        mentions: targetJids,
      });
    } catch (error: any) {
      await sock.sendMessage(groupJid, {
        text: `❌ Failed to remove member(s): ${error.message}`,
      });
    }
  }
}
