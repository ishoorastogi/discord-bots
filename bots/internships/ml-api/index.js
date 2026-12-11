"use strict";

const MLClient = require("./client");
const { loadMLConfig, DEFAULT_ML_CONFIG, ENV_NAMES } = require("./config");
const { ERROR_CODES, MLClientError } = require("./errors");

function createMLClient(configuration = {}, dependencies) {
  return new MLClient(configuration, dependencies);
}

module.exports = {
  MLClient,
  createMLClient,
  loadMLConfig,
  DEFAULT_ML_CONFIG,
  ENV_NAMES,
  ERROR_CODES,
  MLClientError,
};
