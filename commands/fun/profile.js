/**
 * commands/fun/profile.js
 * View or manage what the bot remembers about you across servers and DMs.
 */
const { EmbedBuilder, PermissionFlagsBits } = require("discord.js");
const db = require("../../utils/database");
const { C, errorEmbed, successEmbed, footerQuip } = require("../../utils/embeds");

async function isCallerAdmin(interaction) {
  if (interaction.memberPermissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (interaction.member?.permissions?.has(PermissionFlagsBits.Administrator)) return true;
  if (interaction.guild && interaction.member) {
    const config = db.getGuildConfig(interaction.guild.id);
    if (config?.adminRoleId && interaction.member.roles?.cache?.has(config.adminRoleId)) return true;
  }
  if (!interaction.guild && process.env.GUILD_ID && interaction.client) {
    const homeGuild = interaction.client.guilds.cache.get(process.env.GUILD_ID);
    const callerId = (interaction.user || interaction.author)?.id;
    if (homeGuild && callerId) {
      const member = homeGuild.members.cache.get(callerId)
        || await homeGuild.members.fetch(callerId).catch(() => null);
      if (member) {
        if (member.permissions?.has(PermissionFlagsBits.Administrator)) return true;
        const config = db.getGuildConfig(homeGuild.id);
        if (config?.adminRoleId && member.roles.cache.has(config.adminRoleId)) return true;
      }
    }
  }
  return false;
}

module.exports = {
  name: "profile",
  description: "View or manage what the bot remembers about you (Admins can inspect other users).",
  async execute(interaction) {
    const caller = interaction.user || interaction.author;
    let targetUser = interaction.options?.getUser?.("user") || null;
    const rawSub = interaction.options?.getSubcommand?.() || "view";
    const sub = ["view", "wipe", "clear", "forget"].includes(rawSub) ? rawSub : "view";
    if (!targetUser) {
      targetUser = interaction.options?.getUser?.("user") || caller;
    }

    if (sub === "wipe" || sub === "clear" || sub === "forget") {
      db.clearUserMemory(caller.id);
      return interaction.reply({
        embeds: [
          successEmbed(
            "Memory Cleared",
            "I have completely forgotten your preferred name, stored facts, and past conversations. Fresh start! 🌱"
          ),
        ],
        ephemeral: true,
      });
    }

    // Privacy gate: only Admins can inspect another user's saved memory
    if (targetUser.id !== caller.id) {
      const admin = await isCallerAdmin(interaction);
      if (!admin) {
        return interaction.reply({
          embeds: [
            errorEmbed("Only server Administrators can view someone else's saved memory! 🔒"),
          ],
          ephemeral: true,
        });
      }
    }

    // Default: view profile
    const profile = db.getUserProfile(targetUser.id);
    const conversation = db.getUserConversation(targetUser.id, 120);
    const dmHistory = db.getUserDmHistory(targetUser.id, 150);

    const preferredName = profile.preferredName || "*Not set yet*";
    const totalFacts = profile.facts ? profile.facts.length : 0;
    const shownFacts = (profile.facts || []).slice(-15);
    const factsList = shownFacts.length > 0
      ? shownFacts.map((f, i) => `\`${i + 1}.\` ${f}`).join("\n") + (totalFacts > 15 ? `\n*...and ${totalFacts - 15} older facts saved in deep memory!*` : "")
      : "*No specific facts stored yet.*";

    const summaryText = profile.summary
      ? `${profile.summary.slice(0, 500)}${profile.summary.length > 500 ? "..." : ""}`
      : "*No summary built yet.*";

    const isInspectingOther = targetUser.id !== caller.id;
    const embed = new EmbedBuilder()
      .setColor(C.primary)
      .setTitle(`🧠  Memory Profile: ${targetUser.username}`)
      .setDescription(
        `${isInspectingOther ? `*(Admin Memory Inspection for <@${targetUser.id}> — visible only to you)*` : `Here is what I automatically remember about you across all servers and DMs.`}\n\n` +
        `**Preferred Name:**\n> **${preferredName}**\n\n` +
        `**Memory Summary:**\n${summaryText}\n\n` +
        `**Known Facts & Preferences (${totalFacts} saved):**\n${factsList}\n\n` +
        `**Stored Memory Logs:** \`${conversation.length}\` total turns • \`${dmHistory.length}\` DM messages saved` +
        (isInspectingOther ? "" : `\n\n*Tip: To wipe your memory, use \`/profile wipe\` or \`!forgetme\`.*`)
      )
      .setFooter({ text: footerQuip(isInspectingOther ? "Admin-only memory view" : "Personalized bot memory") })
      .setTimestamp();

    return interaction.reply({ embeds: [embed], ephemeral: true });
  },
};
