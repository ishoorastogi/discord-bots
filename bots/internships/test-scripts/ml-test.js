import net from "node:net";
import fs from "node:fs";

const internships = JSON.parse(
    fs.readFileSync(
        new URL("./test-data/internship.json", import.meta.url),
        "utf8"
    )
);

const request = {
    tag: "internship",
    data: internships
};

// Verify that the internship payload is good and well
console.log("ML Internship Request:");
console.log(JSON.stringify(request, null, 2));

const HOST = "127.0.0.1";
const PORT = 8765;

// Encode the request
const payload = Buffer.from(JSON.stringify(request), "utf8");

// Create the four-byte length prefix
const header = Buffer.alloc(4);
header.writeUInt32BE(payload.length, 0);

// Combine the header and payload
const message = Buffer.concat([header, payload]);

// Store incoming response data
let responseBuffer = Buffer.alloc(0);
let responseLength = null;

// Establish TCP connection
const client = net.createConnection({
    host: HOST,
    port: PORT
});

// Send the request once connected
client.on("connect", () => {
    console.log("Connected to ML service");

    client.write(message);

    console.log("Request sent to ML service");
});

// Receive the response
client.on("data", (chunk) => {
    responseBuffer = Buffer.concat([responseBuffer, chunk]);

    // Read the response length
    if (responseLength === null && responseBuffer.length >= 4) {
        responseLength = responseBuffer.readUInt32BE(0);
        responseBuffer = responseBuffer.subarray(4);
    }

    // Wait until the entire response has arrived
    if (
        responseLength !== null &&
        responseBuffer.length >= responseLength
    ) {
        try {
            const response = JSON.parse(
                responseBuffer
                    .subarray(0, responseLength)
                    .toString("utf8")
            );

            console.log("\nML Service Response:");
            console.log(JSON.stringify(response, null, 2));

            if (!response.success) {
                process.exitCode = 1;
            }

            client.end();
        } catch (error) {
            console.error("Invalid response:", error.message);
            process.exitCode = 1;
            client.destroy();
        }
    }
});

// Handle connection errors
client.on("error", (error) => {
    console.error("Connection error:", error.message);
    process.exitCode = 1;
});

// Handle timeouts
client.setTimeout(15000);

client.on("timeout", () => {
    console.error("ML service connection timed out");
    process.exitCode = 1;
    client.destroy();
});

// Handle connection closure
client.on("close", () => {
    console.log("Disconnected from ML service");
});