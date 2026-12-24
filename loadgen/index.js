// Evaluation load generator. It targets the Service name, so it keeps running
// across pod deletions and offers the same load in every campaign arm.
// Client-side recording also counts failures that never reach the service.

const express = require('express');
const { createStats, record, summarise, sendRequest } = require('./stats');

const positive = (name, fallback) => {
    const value = Number(process.env[name] ?? fallback);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${name}: ${process.env[name]}`);
    return value;
};

const PORT = positive('PORT', 3005);
const TARGET_URL = process.env.TARGET_URL || 'http://service-a:3000/api';
const WORKERS = positive('WORKERS', 4);
const TARGET_RPS = positive('TARGET_RPS', 5.6);
const REQUEST_TIMEOUT_MS = positive('REQUEST_TIMEOUT_MS', 5000);
const REPORT_INTERVAL_MS = positive('REPORT_INTERVAL_MS', 10000);
const WORKER_INTERVAL_MS = Math.round((WORKERS * 1000) / TARGET_RPS);

let stats = createStats(0);

function issueRequest() {
    // Held per request, so a reply arriving after /reset lands in the old window.
    const window = stats;
    sendRequest(TARGET_URL, REQUEST_TIMEOUT_MS, (result) => record(window, result));
}

const app = express();
app.disable('x-powered-by');

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'loadgen', workers: WORKERS, targetRps: TARGET_RPS });
});

app.get('/stats', (_req, res) => {
    res.json(summarise(stats));
});

app.post('/reset', (_req, res) => {
    stats = createStats(stats.generation + 1);
    console.log(`[loadgen] counters reset (generation ${stats.generation})`);
    res.json({ status: 'RESET', generation: stats.generation, startedAt: stats.startedAt });
});

app.listen(PORT, () => {
    console.log(`[loadgen] listening on port ${PORT}, target ${TARGET_URL}, ${TARGET_RPS} rps over ${WORKERS} workers`);

    for (let worker = 0; worker < WORKERS; worker += 1) {
        setTimeout(() => {
            issueRequest();
            setInterval(issueRequest, WORKER_INTERVAL_MS);
        }, Math.round((worker * WORKER_INTERVAL_MS) / WORKERS));
    }

    setInterval(() => console.log(`[loadgen] ${JSON.stringify(summarise(stats))}`), REPORT_INTERVAL_MS);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => process.exit(0));
}
