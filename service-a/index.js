const express = require('express');
const { randomUUID } = require('crypto');
const client = require('prom-client');
const { createCpuSampler, sampleMemoryPercent } = require('./resource-metrics');

const app = express();
app.disable('x-powered-by');
const port = process.env.PORT || 3000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TRACE_ID = /^[\w-]{1,64}$/;
const FAILURE_RATE = Math.min(Math.max(Number(process.env.FAILURE_RATE || 0.05), 0), 1);

const SERVICE_B_URL = process.env.SERVICE_B_URL || 'http://service-b:3001';
const DEPENDENCY_TIMEOUT_MS = Number(process.env.DEPENDENCY_TIMEOUT_MS || 2000);
const DEPENDENCY_MAX_RETRIES = Number(process.env.DEPENDENCY_MAX_RETRIES || 2);
const DEPENDENCY_RETRY_DELAY_MS = Number(process.env.DEPENDENCY_RETRY_DELAY_MS || 100);

const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: 'service_a_' });
register.setDefaultLabels({ service: 'service-a' });

const requestCounter = new client.Counter({
    name: 'service_a_requests_total',
    help: 'Total number of /api requests',
    registers: [register],
});

const errorCounter = new client.Counter({
    name: 'service_a_request_errors_total',
    help: 'Total number of simulated /api errors',
    registers: [register],
});

const latencyHistogram = new client.Histogram({
    name: 'service_a_request_latency_ms',
    help: 'Latency of /api in milliseconds',
    buckets: [25, 50, 100, 200, 300, 500, 1000, 2000],
    registers: [register],
});

const latencyGauge = new client.Gauge({
    name: 'service_a_last_request_latency_ms',
    help: 'Last observed /api latency in milliseconds',
    registers: [register],
});

const dependencyRequestCounter = new client.Counter({
    name: 'service_a_dependency_requests_total',
    help: 'Total requests to Service B',
    labelNames: ['status'],
    registers: [register],
});

const dependencyLatencyHistogram = new client.Histogram({
    name: 'service_a_dependency_latency_ms',
    help: 'Latency of dependency calls to Service B',
    buckets: [10, 25, 50, 100, 200, 500, 1000, 2000],
    registers: [register],
});

const dependencyErrorCounter = new client.Counter({
    name: 'service_a_dependency_errors_total',
    help: 'Total dependency errors from Service B',
    labelNames: ['type'],
    registers: [register],
});

const cpuGauge = new client.Gauge({
    name: 'app_cpu_usage_percent',
    help: 'Approximate process CPU usage percent',
    labelNames: ['service'],
    registers: [register],
});

const memoryGauge = new client.Gauge({
    name: 'app_memory_usage_percent',
    help: 'Approximate process memory usage percent',
    labelNames: ['service'],
    registers: [register],
});

const sampleCpuPercent = createCpuSampler();

function updateResourceMetrics() {
    const cpuPercent = sampleCpuPercent();
    const memoryPercent = sampleMemoryPercent();

    cpuGauge.set({ service: 'service-a' }, Number(cpuPercent.toFixed(2)));

    // With no memory limit the reading is NaN; keep the last value, not 0%.
    if (Number.isFinite(memoryPercent)) {
        memoryGauge.set({ service: 'service-a' }, Number(memoryPercent.toFixed(2)));
    }
}

setInterval(updateResourceMetrics, 5000);
updateResourceMetrics();

async function callDependency(path, traceId) {
    const response = await fetch(new URL(path, SERVICE_B_URL), {
        headers: { 'x-trace-id': traceId, 'x-request-id': `${traceId}-${Date.now()}` },
        signal: AbortSignal.timeout(DEPENDENCY_TIMEOUT_MS),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(`HTTP ${response.status}`), { httpStatus: response.status });
    }
    return response.json();
}

function classifyFailure(error) {
    if (error.httpStatus) return 'http_error';
    return error.name === 'TimeoutError' ? 'timeout' : 'connection';
}

async function callDependencyWithRetry(path, traceId) {
    let lastError;

    for (let attempt = 0; attempt <= DEPENDENCY_MAX_RETRIES; attempt++) {
        const startTime = Date.now();
        try {
            const result = await callDependency(path, traceId);
            const latencyMs = Date.now() - startTime;
            dependencyLatencyHistogram.observe(latencyMs);
            dependencyRequestCounter.inc({ status: 'success' });
            return { result, latencyMs, error: null };
        } catch (error) {
            const type = classifyFailure(error);
            lastError = type;
            dependencyLatencyHistogram.observe(Date.now() - startTime);
            dependencyRequestCounter.inc({ status: type === 'timeout' ? 'timeout' : 'error' });
            dependencyErrorCounter.inc({ type });

            // HTTP error responses are not retried; only timeouts and connection errors.
            if (type === 'http_error' || attempt === DEPENDENCY_MAX_RETRIES) break;
            await sleep(DEPENDENCY_RETRY_DELAY_MS);
        }
    }

    return { result: null, latencyMs: null, error: lastError };
}

app.get('/api', async (req, res) => {
    requestCounter.inc();

    // Caller-supplied IDs are forwarded and echoed, so only plain ones are accepted.
    const supplied = req.headers['x-trace-id'];
    const traceId = typeof supplied === 'string' && TRACE_ID.test(supplied) ? supplied : `trace-${randomUUID()}`;
    const overallStart = Date.now();

    const localLatencyMs = Math.floor(Math.random() * 200) + 20;
    await sleep(localLatencyMs);

    const { result: depResult, latencyMs: depLatency, error: depError } = await callDependencyWithRetry('/work', traceId);

    const totalLatencyMs = Date.now() - overallStart;
    latencyHistogram.observe(totalLatencyMs);
    latencyGauge.set(totalLatencyMs);

    const isLocalError = Math.random() < FAILURE_RATE;
    if (isLocalError) {
        errorCounter.inc();
        return res.status(500).json({
            service: 'service-a',
            ok: false,
            message: 'Simulated local failure',
            latencyMs: totalLatencyMs,
            traceId,
        });
    }

    if (depError) {
        errorCounter.inc();
        return res.status(502).json({
            service: 'service-a',
            ok: false,
            message: 'Dependency failure',
            error: depError,
            dependencyLatencyMs: depLatency,
            totalLatencyMs,
            traceId,
        });
    }

    return res.json({
        service: 'service-a',
        ok: true,
        message: 'API response',
        localLatencyMs,
        dependencyLatencyMs: depLatency,
        totalLatencyMs,
        dependencyResult: depResult,
        traceId,
        timestamp: new Date().toISOString(),
    });
});

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'service-a' });
});

app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
});

app.listen(port, () => {
    console.log(`[service-a] listening on port ${port}`);
    console.log(`[service-a] dependency: ${SERVICE_B_URL}`);
    console.log(`[service-a] dependency timeout: ${DEPENDENCY_TIMEOUT_MS}ms, retries: ${DEPENDENCY_MAX_RETRIES}`);
});

// Exit at once, so a deleted pod drops its in-flight requests like a crash
// would; that disruption is what the campaign measures.
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => process.exit(0));
}
