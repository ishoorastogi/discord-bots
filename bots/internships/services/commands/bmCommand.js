const {
    getCurrentBMInternships,
    getCurrentBMInternshipsDetailed,
} = require("../getCurrentInternships");
const { classificationSourceLabel, classificationsForInternships } = require("../classificationPresentation");
const { registerManualLearningDelivery } = require("../manualLearningDelivery");

const {
    getInternshipsToSend,
    saveShownInternships,
} = require("../runInternshipDigest");

const {
    formatInternshipDate,
} = require("../internshipDateFormatter");

async function execute(message, client, backend, args, controls) {
    const detailed = typeof getCurrentBMInternshipsDetailed === "function"
        ? await getCurrentBMInternshipsDetailed() : null;
    const bmInternships = detailed ? detailed.internships : await getCurrentBMInternships();

    const {
        internshipsToSend,
        sentInternships,
        sentIds,
    } = await getInternshipsToSend(
        bmInternships,
        5
    );

    if (internshipsToSend.length === 0) {
        await message.reply(
            "No current Biomedical Engineering internships were found."
        );
        return;
    }

    const response = [
        "**Top 5 Biomedical Engineering Internships**",
        detailed && classificationSourceLabel(classificationsForInternships(internshipsToSend, detailed.classification)),
        "",
        ...internshipsToSend.map(
            (internship, index) =>
                [
                    `**${index + 1}. ${internship.company}**`,
                    internship.role,
                    `📍 ${internship.location}`,
                    `📅 ${formatInternshipDate(internship)}`,
                    `[Apply Here](${internship.applicationUrl})`,
                ].join("\n")
        ),
    ].filter(value => value !== null && value !== false).join("\n\n");

    const sentMessage = await message.reply(response);

    await registerManualLearningDelivery({
        learning: controls?.learning, message: sentMessage, internships: internshipsToSend, detailed,
    });

    await saveShownInternships({
        internshipsToSend,
        sentInternships,
        sentIds,
    });
}

module.exports = {
    name: "/bm",
    execute,
};
