"use strict";

const { randomUUID } = require("node:crypto");
const { feedbackPayload } = require("./contracts");

function buildFeedback(poll, aggregate, { submissionId = randomUUID(), closedAt = new Date().toISOString() } = {}) {
  const reservation = poll.reservation;
  const candidate = reservation.candidate;
  const payload = {
    submissionId,
    pollId: poll.messageId,
    reservationId: reservation.reservationId,
    internshipId: reservation.internshipId,
    company: candidate.company,
    title: reservation.title,
    applicationUrl: candidate.applicationUrl,
    modelVersion: reservation.modelVersion,
    originalClassifications: [...candidate.categories],
    selectionMethod: reservation.selectionMethod,
    pollOpenedAt: poll.openedAt,
    pollClosedAt: closedAt,
    validVoters: aggregate.validVoters,
    categoryVotes: { ...aggregate.categoryVotes },
    noneOfAboveVotes: aggregate.noneOfAboveVotes,
    invalidBallots: aggregate.invalidBallots,
  };
  if (candidate.location) payload.location = candidate.location;
  if (candidate.probabilities) payload.originalProbabilities = { ...candidate.probabilities };
  if (candidate.uncertainty) payload.originalUncertainty = { ...candidate.uncertainty };
  return feedbackPayload(payload);
}

module.exports = { buildFeedback };
