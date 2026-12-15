const { test } = require("node:test");
const { assert, mock, load, bot } = require("./helpers/unit");
const example = require("../../example-config.json");

function configuration(settings = example) {
    return load(bot + "config.js", {
        [bot + "config.json"]: settings,
        "shared/config/env.js": {
            loadEnvFile: mock.fn(), getEnv: () => "fixture-token", getOptionalEnv: () => undefined,
        },
    });
}

test("configuration maps the JSON schema to the public API and applies optional defaults", () => {
    const configModule = configuration();
    const config = configModule.loadConfig();
    assert.equal(config.cronSchedule, example.internships.schedule);
    assert.deepEqual(config.repository, {
        owner: example.github.repoOwner, repo: example.github.repoName,
        branch: example.github.repoBranch, path: example.github.repoPath,
    });
    assert.deepEqual(configModule.loadRepositoryConfig(), config.repository);
    assert.deepEqual(config.backend, example.backend);
    assert.deepEqual(config.ml, example.ml);
    assert.deepEqual(config.digest, example.digest);
    const minimal = structuredClone(example);
    delete minimal.internships;
    delete minimal.discord.sendStartupTestMessage;
    delete minimal.digest;
    const defaults = configuration(minimal).loadConfig();
    assert.equal(defaults.cronSchedule, "0 8 * * *");
    assert.equal(defaults.timezone, "America/Chicago");
    assert.equal(defaults.runOnStartup, true);
    assert.equal(defaults.sendStartupTestMessage, false);
    assert.deepEqual(defaults.digest, {
        limit: 7, minimumCategories: { cs: 2, ee: 1, me: 1 }, randomCandidatePoolSize: 20,
    });
});

test("digest configuration validates limits, active fields and overlap-compatible minimums", () => {
    const overlap = structuredClone(example);
    overlap.digest.limit = 2;
    overlap.digest.minimumCategories = { cs: 2, ee: 2, me: 2 };
    assert.deepEqual(configuration(overlap).loadConfig().digest.minimumCategories, overlap.digest.minimumCategories);
    for (const digest of [
        { ...example.digest, limit: 0 },
        { ...example.digest, limit: 26 },
        { ...example.digest, randomCandidatePoolSize: 0 },
        { ...example.digest, minimumCategories: { cyber: 1 } },
        { ...example.digest, minimumCategories: { cs: -1 } },
        { ...example.digest, minimumCategories: { cs: 8 } },
    ]) {
        const settings = structuredClone(example);
        settings.digest = digest;
        assert.throws(() => configuration(settings).loadConfig(), /digest/);
    }
});

test("parseBoolean supports JSON booleans, case-insensitive strings and caller defaults", () => {
    const { parseBoolean } = configuration();
    for (const value of [true, "true", " TRUE "]) assert.equal(parseBoolean(value), true);
    for (const value of [false, "false", " FALSE "]) assert.equal(parseBoolean(value, true), false);
    for (const value of [undefined, null, 1, "invalid"]) {
        assert.equal(parseBoolean(value), false);
        assert.equal(parseBoolean(value, true), true);
    }
});

test("setBackendPort preserves disk settings and refreshes configuration only after a successful save", () => {
    const path = require("node:path");
    const diskSettings = structuredClone(example);
    diskSettings.backend.host = "updated-host";
    diskSettings.extra = { preserved: true };
    const read = mock.fn(() => JSON.stringify(diskSettings));
    const write = mock.fn();
    const configModule = load(bot + "config.js", {
        [bot + "config.json"]: structuredClone(example),
        "shared/config/env.js": {
            loadEnvFile: mock.fn(), getEnv: () => "fixture-token", getOptionalEnv: () => undefined,
        },
        "node:fs": { readFileSync: read, writeFileSync: write },
    });

    for (const port of [999, 10000, "9000", 9000.5]) {
        assert.throws(() => configModule.setBackendPort(port), /four-digit/);
    }
    assert.equal(write.mock.callCount(), 0);

    configModule.setBackendPort(9000);
    const [configPath, content, encoding] = write.mock.calls[0].arguments;
    assert.equal(configPath, path.join(require("./helpers/unit").root, bot, "config.json"));
    assert.equal(encoding, "utf8");
    assert.deepEqual(JSON.parse(content), {
        ...diskSettings, backend: { ...diskSettings.backend, port: 9000 },
    });
    assert.equal(configModule.loadConfig().backend.port, 9000);

    write.mock.mockImplementation(() => { throw new Error("write failed"); });
    assert.throws(() => configModule.setBackendPort(8001), /write failed/);
    assert.equal(configModule.loadConfig().backend.port, 9000);
});

test("configuration reports missing files and malformed JSON with actionable context", () => {
    for (const [error, pattern] of [
        [Object.assign(new Error("not found"), { code: "MODULE_NOT_FOUND" }), /Copy example-config.json/],
        [new SyntaxError("Unexpected token in JSON"), /Unable to load bots\/internships\/config.json: Unexpected token/],
    ]) {
        assert.throws(() => load(bot + "config.js", { [bot + "config.json"]: error }), pattern);
    }
});

for (const [key, value] of [
    ["internships.schedule", "invalid"], ["internships.timezone", "Invalid/Zone"],
    ["github.repoOwner", ""], ["github.repoPath", null],
    ["backend.host", ""],
    ["backend.port", 0], ["backend.port", 65536], ["backend.port", "8000"],
]) {
    test(`configuration rejects invalid ${key}`, () => {
        const settings = structuredClone(example);
        const [section, name] = key.split(".");
        settings[section][name] = value;
        assert.throws(() => configuration(settings).loadConfig(), error => error.message.includes(key));
    });
}
