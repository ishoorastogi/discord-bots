const { isBotOwner } = require("../botOwner");
const { logError } = require("../../../../shared/utils/logger");

async function execute(message) {
    if (!isBotOwner(message.author?.id)) {
        await message.reply("Only the bot owner can restart the bot.");
        return;
    }
    // Wait for Discord to accept the acknowledgement before shutdown disconnects the client.
    await message.reply("Restarting the bot...");

    try {
        // The existing SIGTERM handler closes Discord and PostgreSQL before exiting.
        // Docker Compose's restart policy starts a fresh container process afterward.
        process.kill(process.pid, "SIGTERM");
    } catch (error) {
        logError("Failed to restart the brotherhood bot.", error);
        try {
            await message.reply("Could not restart the bot. Check the bot logs.");
        } catch (replyError) {
            logError("Failed to send the restart failure message.", replyError);
        }
    }
}

module.exports = { name: "/restart", execute };
