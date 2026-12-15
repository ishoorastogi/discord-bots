const {
    getCurrentInternships,
    getCurrentInternshipsDetailed,
} = require("../getCurrentInternships");
const { classificationSourceLabel, classificationsForInternships } = require("../classificationPresentation");
const { registerManualLearningDelivery } = require("../manualLearningDelivery");

const {
    formatInternshipDate,
} = require("../internshipDateFormatter");

async function execute(message, client, backend, args, controls) {
    const detailed = typeof getCurrentInternshipsDetailed === "function"
        ? await getCurrentInternshipsDetailed() : null;
    const internships = (detailed ? detailed.internships : await getCurrentInternships()).slice(0, 5);

    if (internships.length === 0) {
        await message.reply(
            "No current internships were found."
        );
        return;
    }

    const response = [
        "5 Latest Internships",
        detailed && classificationSourceLabel(classificationsForInternships(internships, detailed.classification)),
        ...internships.map
        (
            (internship, index) =>
                [
                    `${index + 1}. ${internship.company}`,
                    internship.role,
                    `${internship.location || "Location not provided"}`,
                    `${formatInternshipDate(internship)}`,
                    `[Apply Here](${internship.applicationUrl})`,
                ].join("\n")
        ),
    ].filter(Boolean).join("\n");

    const sentMessage = await message.reply(response);
    await registerManualLearningDelivery({
        learning: controls?.learning, message: sentMessage, internships, detailed,
    });
}

module.exports = {
    name: "/latest",
    execute,
};
