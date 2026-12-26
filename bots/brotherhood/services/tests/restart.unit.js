const assert = require("node:assert/strict");
const { test } = require("node:test");
const restartCommand = require("../commands/restartCommand");
const { createMentionHandler } = require("../commands/handleMentionCommand");
const { createRouter } = require("../router");

function fixture(t) {
    const previousOwnerId = process.env.BOT_OWNER_ID;
    t.after(() => {
        if (previousOwnerId === undefined) delete process.env.BOT_OWNER_ID;
        else process.env.BOT_OWNER_ID = previousOwnerId;
    });
    process.env.BOT_OWNER_ID = " owner ";

    const replies = [];
    const message = {
        author: { id: "owner", bot: false },
        content: "<@123> /restart",
        mentions: { users: new Map([["123", {}]]) },
        async reply(response) { replies.push(response); },
    };
    const kill = t.mock.method(process, "kill", (pid, signal) => {
        assert.deepEqual(replies, ["Restarting the bot..."]);
        assert.equal(pid, process.pid);
        assert.equal(signal, "SIGTERM");
        return true;
    });
    t.mock.method(console, "error", () => {});
    return { message, replies, kill };
}

test("restart rejects nonowners and missing owner configuration before signaling", async t => {
    const f = fixture(t);
    f.message.author.id = "viewer";
    await restartCommand.execute(f.message);
    f.message.author.id = "owner";
    for (const ownerId of [undefined, "", "   "]) {
        if (ownerId === undefined) delete process.env.BOT_OWNER_ID;
        else process.env.BOT_OWNER_ID = ownerId;
        await restartCommand.execute(f.message);
    }
    assert.equal(f.kill.mock.callCount(), 0);
    assert.equal(f.replies.length, 4);
    assert.ok(f.replies.every(reply => /Only the bot owner/.test(reply)));
});

test("registered restart works without a database and sends SIGTERM to this process", async t => {
    const f = fixture(t);
    const handleMentionCommand = createMentionHandler(createRouter(null));
    await handleMentionCommand(f.message, { user: { id: "123" } });
    assert.equal(f.kill.mock.callCount(), 1);
});

test("restart waits for the acknowledgement before signaling", async t => {
    const f = fixture(t);
    let acknowledge;
    f.message.reply = () => new Promise(resolve => { acknowledge = resolve; });

    const pendingRestart = restartCommand.execute(f.message);
    await Promise.resolve();
    assert.equal(f.kill.mock.callCount(), 0);

    f.replies.push("Restarting the bot...");
    acknowledge();
    await pendingRestart;
    assert.equal(f.kill.mock.callCount(), 1);
});

test("restart does not signal if the acknowledgement fails", async t => {
    const f = fixture(t);
    f.message.reply = async () => { throw new Error("Discord unavailable"); };
    await assert.rejects(restartCommand.execute(f.message), /Discord unavailable/);
    assert.equal(f.kill.mock.callCount(), 0);
});

test("restart reports a failure to signal the process", async t => {
    const f = fixture(t);
    f.kill.mock.mockImplementation(() => { throw new Error("signal unavailable"); });
    await restartCommand.execute(f.message);
    assert.match(f.replies.at(-1), /Could not restart/);
});
