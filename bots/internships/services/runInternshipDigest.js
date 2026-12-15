const fs = require("fs/promises");
const path = require("path");

const {
    createInternshipId,
    getInternshipIdentityKeys,
} = require("./internshipFilter");

const { selectDigestInternships } = require("./digestSelection");
const { logWarn } = require("../../../shared/utils/logger");

const {
    sendInternshipNotification,
} = require("../sendInternshipNotification");

const SENT_INTERNSHIPS_PATH = path.join(
    __dirname,
    "../data/sentInternships.json"
);

async function readSentInternships() {
    try {
        const contents = await fs.readFile(
            SENT_INTERNSHIPS_PATH,
            "utf8"
        );

        const sentInternships = JSON.parse(contents);

        if (!Array.isArray(sentInternships)) {
            return [];
        }

        return sentInternships;
    } catch (error) {
        if (error.code === "ENOENT") {
            return [];
        }

        throw error;
    }
}

function getSavedInternshipId(internship) {
    if (typeof internship === "string") {
        return internship;
    }

    if (internship?.id) {
        return internship.id;
    }

    return createInternshipId(internship);
}

function addIdentityKeys(target, internship) {
    for (const key of getInternshipIdentityKeys(
        internship
    )) {
        target.add(key);
    }
}

function hasAnyIdentityKey(target, internship) {
    for (const key of getInternshipIdentityKeys(
        internship
    )) {
        if (target.has(key)) {
            return true;
        }
    }

    return false;
}

function createSavedInternship(internship) {
    return {
        id: createInternshipId(internship),
        company: internship.company,
        role: internship.role,
        location: internship.location,
        locations: internship.locations,
        applicationUrl: internship.applicationUrl,
        datePosted: internship.datePosted,
    };
}

async function writeSentInternships(internships) {
    await fs.writeFile(
        SENT_INTERNSHIPS_PATH,
        JSON.stringify(internships, null, 2),
        "utf8"
    );
}

function selectInternshipsFromHistory({
    internships,
    sentInternships,
    limit = 5,
}) {
    const sentIds = new Set();

    for (const internship of sentInternships) {
        addIdentityKeys(sentIds, internship);
    }

    const newInternships = internships.filter(
        (internship) =>
            !hasAnyIdentityKey(sentIds, internship)
    );

    const internshipsToSend = newInternships.slice(
        0,
        limit
    );

    if (internshipsToSend.length < limit) {
        const remainingSlots =
            limit - internshipsToSend.length;

        const fallbackInternships = internships
            .filter((internship) =>
                hasAnyIdentityKey(sentIds, internship)
            )
            .slice(0, remainingSlots);

        internshipsToSend.push(
            ...fallbackInternships
        );
    }

    return {
        internshipsToSend,
        sentIds,
    };
}

async function getInternshipsToSend(
    internships,
    limit = 5
) {
    const sentInternships =
        await readSentInternships();

    const {
        internshipsToSend,
        sentIds,
    } = selectInternshipsFromHistory({
        internships,
        sentInternships,
        limit,
    });

    return {
        internshipsToSend,
        sentInternships,
        sentIds,
    };
}

async function saveShownInternships({
    internshipsToSend,
    sentInternships,
    sentIds,
}) {
    for (const internship of internshipsToSend) {
        if (!hasAnyIdentityKey(sentIds, internship)) {
            sentInternships.push(
                createSavedInternship(internship)
            );

            addIdentityKeys(sentIds, internship);
        }
    }

    await writeSentInternships(
        sentInternships.filter(
            (internship) =>
                typeof internship !== "string"
        )
    );
}

async function runInternshipDigest({
    client,
    channelId,
    retrievalService,
    digestConfig,
    random = Math.random,
    onDelivered,
}) {
    if (!retrievalService || typeof retrievalService.classifyCurrentInternships !== "function") {
        throw new TypeError("Scheduled digest requires the production retrieval service");
    }
    const { classification } = await retrievalService.classifyCurrentInternships();
    const sentInternships = await readSentInternships();
    const selection = selectDigestInternships({
        classification,
        sentInternships,
        config: digestConfig,
        random,
    });
    const internshipsToSend = selection.internships;
    if (Object.keys(selection.diagnostics.unmetMinimums).length > 0) {
        logWarn(`[ML] Digest category minimums unmet: ${JSON.stringify(selection.diagnostics.unmetMinimums)}`);
    }
    if (internshipsToSend.length === 0) return [];

    const message = await sendInternshipNotification(
        client,
        channelId,
        internshipsToSend,
        {
            entries: selection.entries,
            groups: selection.groups,
            sourceLabel: selection.sourceLabel,
        }
    );

    if (typeof onDelivered === "function") {
        try {
            await onDelivered({
                message,
                channelId,
                entries: selection.entries,
                internships: internshipsToSend,
            });
        } catch (cause) {
            logWarn(`[Learning] Could not persist successful digest delivery: ${cause.code || cause.message}`);
        }
    }

    const sentIds = new Set();
    for (const internship of sentInternships) addIdentityKeys(sentIds, internship);
    await saveShownInternships({
        internshipsToSend,
        sentInternships,
        sentIds,
    });

    return internshipsToSend;
}

module.exports = {
    createSavedInternship,
    getSavedInternshipId,
    getInternshipsToSend,
    readSentInternships,
    runInternshipDigest,
    saveShownInternships,
    writeSentInternships,
};
