/**
 * commands/fun/profile.js
 * View or manage what the bot remembers about you across servers and DMs.
 */
const { EmbedBuilder } = require("discord.js");
const db = require("../../utils/database");
const { C, errorEmbed, successEmbed, footerQuip } = require("../../utils/embeds");

module.exports = {
  name: "profile",
  description: "View or manage what the bot remembers about you.",
  async execute(interaction) {
    const user = interaction.user || interaction.author;
    const sub = interaction.options?.getSubcommand?.() || "view";

    if (sub === "wipe" || sub === "clear" || sub === "forget") {
      db.clearUserMemory(user.id);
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

    // Default: view profile
    const profile = db.getUserProfile(user.id);
    const conversation = db.getUserConversation(user.id, 120);
    const dmHistory = db.getUserDmHistory(user.id, 150);

    const preferredName = profile.preferredName || "*Not set yet (just tell me your name in chat!)*";
    const totalFacts = profile.facts ? profile.facts.length : 0;
    const shownFacts = (profile.facts || []).slice(-15);
    const factsList = shownFacts.length > 0
      ? shownFacts.map((f, i) => `\`${i + 1}.\` ${f}`).join("\n") + (totalFacts > 15 ? `\n*...and ${totalFacts - 15} older facts saved in deep memory!*` : "")
      : "*No specific facts stored yet. Just chat with me in DMs or servers!*";

    const summaryText = profile.summary
      ? `${profile.summary.slice(0, 500)}${profile.summary.length > 500 ? "..." : ""}`
      : "*Building your summary automatically as we talk!*";

    const embed = new EmbedBuilder()
      .setColor(C.primary)
      .setTitle(`🧠  Memory Profile: ${user.username}`)
      .setDescription(
        `Here is what I automatically remember about you across all servers and DMs.\n\n` +
        `**Preferred Name:**\n> **${preferredName}**\n\n` +
        `**Memory Summary:**\n${summaryText}\n\n` +
        `**Known Facts & Preferences (${totalFacts} saved):**\n${factsList}\n\n` +
        `**Stored Memory Logs:** \`${conversation.length}\` total turns • \`${dmHistory.length}\` DM messages saved\n\n` +
        `*Tip: To wipe your memory, use \`/profile wipe\` or \`!forgetme\`.*`
      )
      .setFooter({ text: footerQuip("Personalized bot memory") })
      .setTimestamp();

    return interaction.reply({ embeds: [embed], ephemeral: true });
  },
};
