"use strict";

const CATEGORIES = Object.freeze([
  "software_engineering",
  "machine_learning_ai",
  "data_science_analytics",
  "cybersecurity",
  "electrical_engineering",
  "mechanical_engineering",
  "biomedical_engineering",
  "information_technology_systems",
  "computer_engineering",
]);

const ANSWERS = Object.freeze([
  ["Software Engineering", "software_engineering"],
  ["Machine Learning / AI", "machine_learning_ai"],
  ["Data Science / Analytics", "data_science_analytics"],
  ["Cybersecurity", "cybersecurity"],
  ["Electrical Engineering", "electrical_engineering"],
  ["Mechanical Engineering", "mechanical_engineering"],
  ["Biomedical Engineering", "biomedical_engineering"],
  ["Information Technology / Systems", "information_technology_systems"],
  ["Computer Engineering", "computer_engineering"],
  ["None of the Above", "none_of_the_above"],
]);

const NONE = "none_of_the_above";
const SELECTION_METHODS = new Set(["uncertainty", "random_exploration", "zero_feature"]);
const FEEDBACK_STATES = new Set([
  "accepted_training", "accepted_evaluation", "rejected", "pending_review",
]);

module.exports = { ANSWERS, CATEGORIES, FEEDBACK_STATES, NONE, SELECTION_METHODS };
