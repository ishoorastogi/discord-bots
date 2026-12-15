"use strict";

const { ANSWERS } = require("./constants");

function values(collection) {
  if (!collection) return [];
  if (typeof collection.values === "function") return [...collection.values()];
  return Array.isArray(collection) ? collection : [];
}

function pollPayload(candidate, duration, nonce) {
  const location = candidate.location || (Array.isArray(candidate.locations) ? candidate.locations.join(", ") : null);
  const lines = [
    `**${candidate.role}**`,
    `**Company:** ${candidate.company}`,
    location ? `**Location:** ${location}` : null,
    `[View internship](${candidate.applicationUrl})`,
    "Choose every technical category that applies. Your feedback improves internship classification.",
    "Select **None of the Above** only by itself; ballots combining it with another answer are excluded.",
  ].filter(Boolean);
  return {
    content: lines.join("\n").slice(0, 2000),
    allowedMentions: { parse: [], users: [], roles: [], repliedUser: false },
    nonce,
    enforceNonce: true,
    poll: {
      question: { text: "Which technical categories best describe this internship?" },
      answers: ANSWERS.map(([text]) => ({ text })),
      duration,
      allowMultiselect: true,
    },
  };
}

function answerMapping(message) {
  if (!message?.poll || message.poll.allowMultiselect !== true) {
    throw new Error("Discord did not return the expected multi-select poll");
  }
  const expected = new Map(ANSWERS);
  const mapping = {};
  for (const answer of values(message.poll.answers)) {
    const canonical = expected.get(answer.text);
    if (!canonical || !Number.isInteger(answer.id) || Object.hasOwn(mapping, String(answer.id))) {
      throw new Error("Discord returned an unknown or duplicate poll answer");
    }
    mapping[String(answer.id)] = canonical;
  }
  if (Object.keys(mapping).length !== ANSWERS.length || new Set(Object.values(mapping)).size !== ANSWERS.length) {
    throw new Error("Discord did not return all ten poll answer identifiers");
  }
  return mapping;
}

function createPollService({ client, channelId, durationHours = 24 } = {}) {
  if (!client?.channels?.fetch) throw new TypeError("Poll service requires a Discord client");
  if (typeof channelId !== "string" || !channelId.trim()) throw new TypeError("Poll channel ID is required");

  async function channel(id = channelId) {
    const result = await client.channels.fetch(id);
    if (!result || typeof result.send !== "function" || !result.messages?.fetch) {
      const failure = new Error("Configured learning channel is unavailable or not text-based");
      failure.code = "INVALID_POLL_CHANNEL";
      failure.discordSendAttempted = false;
      throw failure;
    }
    return result;
  }

  function describe(message) {
    const mapping = answerMapping(message);
    return {
      messageId: String(message.id),
      channelId: String(message.channelId || message.channel?.id || channelId),
      guildId: String(message.guildId || message.guild?.id || ""),
      answerMapping: mapping,
      openedAt: (message.createdAt instanceof Date ? message.createdAt : new Date()).toISOString(),
      expiresAt: (message.poll.expiresAt instanceof Date
        ? message.poll.expiresAt
        : new Date(Date.now() + durationHours * 60 * 60 * 1000)).toISOString(),
    };
  }

  async function post(reservation, operation) {
    const destination = await channel(operation.channelId || channelId);
    try {
      const message = await destination.send(pollPayload(reservation.candidate, durationHours, operation.nonce));
      return { message, ...describe(message) };
    } catch (cause) {
      cause.discordSendAttempted ??= true;
      throw cause;
    }
  }

  async function findByNonce(operation) {
    const destination = await channel(operation.channelId || channelId);
    const recent = await destination.messages.fetch({ limit: 100, cache: false });
    const found = values(recent).find(message => String(message.nonce) === String(operation.nonce));
    return found ? { message: found, ...describe(found) } : null;
  }

  async function fetchMessage(poll) {
    const destination = await channel(poll.channelId);
    return destination.messages.fetch({ message: poll.messageId, cache: false, force: true });
  }

  async function send(channelIdentifier, payload) {
    const destination = await channel(channelIdentifier);
    return destination.send({ ...payload, allowedMentions: { parse: [], users: [], roles: [], repliedUser: false } });
  }

  return { answerMapping, describe, fetchMessage, findByNonce, post, send };
}

module.exports = { answerMapping, createPollService, pollPayload };
