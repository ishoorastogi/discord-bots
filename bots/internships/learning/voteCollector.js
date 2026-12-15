"use strict";

const { CATEGORIES, NONE } = require("./constants");

class VoteCollectionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "VoteCollectionError";
    this.code = code;
  }
}

function entries(collection) {
  if (!collection) return [];
  if (typeof collection.entries === "function") return [...collection.entries()];
  if (Array.isArray(collection)) return collection.map(item => [String(item.id), item]);
  return [];
}

function unknownMember(cause) {
  return cause?.code === 10007 || cause?.rawError?.code === 10007;
}

function createVoteCollector({ client, pageSize = 100, memberEligibility } = {}) {
  async function defaultEligibility(user, guildId) {
    if (user.bot) return false;
    if (!guildId) throw new VoteCollectionError("VOTER_GUILD_UNKNOWN", "Poll guild is unavailable");
    let guild;
    try {
      guild = client.guilds.cache?.get(guildId) || await client.guilds.fetch(guildId);
      await guild.members.fetch({ user: user.id, force: true, cache: false });
      return true;
    } catch (cause) {
      if (unknownMember(cause)) return false;
      throw new VoteCollectionError("VOTER_ELIGIBILITY_UNVERIFIED",
        `Could not verify membership for a poll voter`, { cause });
    }
  }
  const eligible = memberEligibility || defaultEligibility;

  async function fetchAll(answer) {
    if (!answer?.voters?.fetch) throw new VoteCollectionError("VOTERS_UNAVAILABLE", "Poll answer voters are unavailable");
    const result = new Map();
    let after;
    for (;;) {
      const page = await answer.voters.fetch({ limit: pageSize, ...(after ? { after } : {}) });
      const pageEntries = entries(page);
      for (const [id, user] of pageEntries) result.set(String(id), user);
      if (pageEntries.length < pageSize) break;
      const next = String(pageEntries.at(-1)[0]);
      if (next === after) throw new VoteCollectionError("VOTER_PAGINATION_STALLED", "Poll voter pagination did not advance");
      after = next;
    }
    return result;
  }

  async function collect(message, pollRecord) {
    const poll = message?.poll;
    if (!poll || poll.resultsFinalized !== true) {
      throw new VoteCollectionError("POLL_NOT_FINALIZED", "Discord has not finalized this poll");
    }
    const ballots = new Map();
    const users = new Map();
    const mapping = pollRecord.answerMapping;
    for (const [, answer] of entries(poll.answers)) {
      const answerId = String(answer.id);
      const canonical = mapping[answerId] || `unknown:${answerId}`;
      const voters = await fetchAll(answer);
      if (!Number.isInteger(answer.voteCount) || answer.voteCount !== voters.size) {
        throw new VoteCollectionError("INCONSISTENT_VOTER_RESULTS",
          `Final count for answer ${answerId} does not match complete voter retrieval`);
      }
      for (const [userId, user] of voters) {
        users.set(userId, user);
        const selected = ballots.get(userId) || new Set();
        selected.add(canonical);
        ballots.set(userId, selected);
      }
    }

    const categoryVotes = Object.fromEntries(CATEGORIES.map(category => [category, 0]));
    let validVoters = 0;
    let noneOfAboveVotes = 0;
    let invalidBallots = 0;
    for (const [userId, selected] of ballots) {
      const user = users.get(userId);
      if (user?.bot || !await eligible(user, pollRecord.guildId)) continue;
      const hasUnknown = [...selected].some(item => item.startsWith("unknown:"));
      if (hasUnknown || (selected.has(NONE) && selected.size > 1) || selected.size === 0) {
        invalidBallots += 1;
        continue;
      }
      validVoters += 1;
      if (selected.has(NONE)) {
        noneOfAboveVotes += 1;
      } else {
        for (const category of selected) {
          if (!CATEGORIES.includes(category)) {
            throw new VoteCollectionError("UNKNOWN_ANSWER", "A ballot contains an unknown answer mapping");
          }
          categoryVotes[category] += 1;
        }
      }
    }
    return { validVoters, categoryVotes, noneOfAboveVotes, invalidBallots };
  }

  return { collect, fetchAll };
}

module.exports = { VoteCollectionError, createVoteCollector };
