const http = require('http');
const hdrHistogram = require('hdr-histogram-js');

function createStats(generation) {
    return {
        generation,
        startedAt: new Date().toISOString(),
        total: 0,
        ok: 0,
        serverErrors: 0,
        clientErrors: 0,
        transportErrors: 0,
        timeouts: 0,
        // Fixed memory for percentiles. Values are stored in microseconds.
        latencyHistogram: hdrHistogram.build({ min: 1, max: 3600000000, sigFigs: 3 }),
    };
}

function record(stats, { statusCode, durationMs, errorType, errorMessage }) {
    stats.total += 1;
    stats.latencyHistogram.recordValue(Math.max(1, durationMs * 1000));

    if (statusCode >= 500) stats.serverErrors += 1;
    else if (statusCode >= 400) stats.clientErrors += 1;
    else if (statusCode > 0) stats.ok += 1;

    if (errorType === 'timeout') stats.timeouts += 1;
    else if (errorType === 'transport') stats.transportErrors += 1;

    if (errorMessage) stats.lastError = errorMessage;
}

function summarise({ latencyHistogram: histogram, lastError, ...counts }) {
    const failures = counts.serverErrors + counts.transportErrors + counts.timeouts;
    const millis = (micros) => (histogram.totalCount === 0 ? null : Number((micros / 1000).toFixed(1)));
    const percentile = (p) => millis(histogram.totalCount && histogram.getValueAtPercentile(p));

    return {
        ...counts,
        failureRatePercent: counts.total === 0 ? null : Number(((failures / counts.total) * 100).toFixed(2)),
        meanMs: millis(histogram.mean),
        p50Ms: percentile(50),
        p95Ms: percentile(95),
        p99Ms: percentile(99),
        maxMs: millis(histogram.maxValue),
    };
}

// Calls done exactly once: destroying a timed-out request also raises 'error'.
function sendRequest(url, timeoutMs, done) {
    const startedAt = Date.now();
    let finished = false;
    const finish = (statusCode, errorType = null, errorMessage = null) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        done({ statusCode, durationMs: Date.now() - startedAt, errorType, errorMessage });
    };

    const request = http.get(url, (response) => {
        response.resume();
        response.on('end', () => finish(response.statusCode));
        response.on('error', (error) => finish(0, 'transport', error.message));
    });
    request.on('error', (error) => finish(0, 'transport', error.message));

    // A deadline for the whole exchange, not just socket inactivity.
    const timer = setTimeout(() => {
        finish(0, 'timeout', `timeout after ${timeoutMs}ms`);
        request.destroy();
    }, timeoutMs);
}

module.exports = { createStats, record, summarise, sendRequest };
