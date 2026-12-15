"use strict";

const { readInternshipRepo } = require("../repos/readInternshipRepo");
const { parseInternships } = require("./internshipParser");
const { selectInternships } = require("../classification");

let productionService = null;

function createInternshipRetrievalService({ readRepository = readInternshipRepo,
    parse = parseInternships, coordinator, select = selectInternships } = {}) {
    if (!coordinator || typeof coordinator.classifyInternships !== "function") {
        throw new TypeError("Internship retrieval requires a classification coordinator");
    }

    async function classifyCurrentInternships() {
        const repositoryFile = await readRepository();
        const parsedInternships = parse(repositoryFile.content);
        const classification = await coordinator.classifyInternships(parsedInternships);
        return { parsedInternships, classification };
    }

    function selectDetailed(classification, field, limit) {
        const count = classification?.classifications?.length || 0;
        const internships = count === 0 ? [] : select(classification, field, limit ?? count);
        const selected = new Set(internships);
        const classifications = (classification?.classifications || [])
            .filter(item => selected.has(item.internship));
        return { field, internships, classifications, classification };
    }

    async function getFieldDetailed(field, limit) {
        const operation = await classifyCurrentInternships();
        return { ...selectDetailed(operation.classification, field, limit), ...operation };
    }

    return { classifyCurrentInternships, selectDetailed, getFieldDetailed };
}

function configureInternshipRetrievalService(service) {
    if (!service || typeof service.getFieldDetailed !== "function") {
        throw new TypeError("A valid internship retrieval service is required");
    }
    productionService = service;
    return service;
}

function getProductionService() {
    if (!productionService) {
        throw new Error("Internship retrieval service has not been configured by the composition root");
    }
    return productionService;
}

const fields = { "": "general", CS: "cs", CE: "ce", EE: "ee", ME: "me", BM: "bm" };
const getDetailed = suffix => getProductionService().getFieldDetailed(fields[suffix]);
const getRecords = async suffix => (await getDetailed(suffix)).internships;

/**
 * Fetches the internship repository and returns all
 * currently valid internships ranked newest-first.
 *
 * This function does not send Discord messages and
 * does not modify sent internship history.
 *
 * @returns {Promise<Array<object>>}
 */
async function getCurrentInternships() {
    return getRecords("");
}

/**
 * Fetches the internship repository and returns all
 * currently valid Computer Science internships ranked
 * newest-first.
 *
 * This function does not send Discord messages and
 * does not modify sent internship history.
 *
 * @returns {Promise<Array<object>>}
 */
async function getCurrentCSInternships() {
    return getRecords("CS");
}

async function getCurrentCEInternships() {
    return getRecords("CE");
}

async function getCurrentMEInternships() {
    return getRecords("ME");
}

async function getCurrentEEInternships() {
    return getRecords("EE");
}

async function getCurrentBMInternships() {
    return getRecords("BM");
}

const getCurrentInternshipsDetailed = () => getDetailed("");
const getCurrentCSInternshipsDetailed = () => getDetailed("CS");
const getCurrentCEInternshipsDetailed = () => getDetailed("CE");
const getCurrentEEInternshipsDetailed = () => getDetailed("EE");
const getCurrentMEInternshipsDetailed = () => getDetailed("ME");
const getCurrentBMInternshipsDetailed = () => getDetailed("BM");

module.exports = {
    createInternshipRetrievalService,
    configureInternshipRetrievalService,
    getCurrentCSInternships,
    getCurrentInternships,
    getCurrentMEInternships,
    getCurrentEEInternships,
    getCurrentBMInternships,
    getCurrentCEInternships,
    getCurrentInternshipsDetailed,
    getCurrentCSInternshipsDetailed,
    getCurrentCEInternshipsDetailed,
    getCurrentEEInternshipsDetailed,
    getCurrentMEInternshipsDetailed,
    getCurrentBMInternshipsDetailed,
};
