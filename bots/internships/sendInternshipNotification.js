const { EmbedBuilder } = require("discord.js");

const {
    sendMessage,
} = require("../../shared/discord/sendMessage");

const {
    formatInternshipDate,
} = require("./services/internshipDateFormatter");

/**
 * Builds a Discord embed containing the selected internships.
 *
 * @param {Array<{
 *   company: string,
 *   role: string,
 *   location: string,
 *   applicationUrl: string,
 *   datePosted: string
 * }>} internships
 * @returns {EmbedBuilder}
 */
function buildInternshipEmbed(internships, options = {}) {
    if (!Array.isArray(internships)) {
        throw new TypeError(
            "buildInternshipEmbed requires an array of internships."
        );
    }

    if (internships.length === 0) {
        throw new Error(
            "Cannot build an internship notification with no internships."
        );
    }

    const description = [
        "Here are the newest available internship listings.",
        options.sourceLabel,
    ].filter(Boolean).join("\n");
    const entryByInternship = new Map(
        (options.entries || []).map(entry => [entry.internship, entry])
    );
    const firstInGroup = new Set(
        (options.groups || []).map(group => group.entries?.[0]?.internship).filter(Boolean)
    );
    const embed = new EmbedBuilder()
        .setTitle("Top Internship Openings")
        .setDescription(description)
        .setTimestamp()
        .setFooter({
            text: "Summer 2027 Internship Bot",
        });

    internships.forEach((internship, index) => {
        const entry = entryByInternship.get(internship);
        const location =
            internship.location || "Location not provided";

        const datePosted =
            formatInternshipDate(internship);

        const groupPrefix = entry && firstInGroup.has(internship)
            ? `${entry.displayCategoryLabel} — ` : "";
        const classificationLine = entry?.fieldLabels?.length
            ? `\n**Classifications:** ${entry.fieldLabels.join(", ")}` : "";
        embed.addFields({
            name:
                `${groupPrefix}${index + 1}. ${internship.company} — ` +
                internship.role,
            value:
                `**Location:** ${location}\n` +
                `**Posted:** ${datePosted}\n` +
                `[Apply here](${internship.applicationUrl})` +
                classificationLine,
        });
    });

    return embed;
}

/**
 * Sends the internship digest to Discord.
 *
 * @param {import("discord.js").Client} client
 * @param {string} channelId
 * @param {Array<object>} internships
 * @returns {Promise<import("discord.js").Message>}
 */
async function sendInternshipNotification(
    client,
    channelId,
    internships,
    options = {}
) {
    if (!client) {
        throw new Error(
            "sendInternshipNotification requires a Discord client."
        );
    }

    if (typeof channelId !== "string" || channelId.trim() === "") {
        throw new Error(
            "sendInternshipNotification requires a channel ID."
        );
    }

    const embed = buildInternshipEmbed(internships, options);

    return sendMessage(client, channelId, {
        embeds: [embed],
    });
}

module.exports = {
    buildInternshipEmbed,
    sendInternshipNotification,
};
