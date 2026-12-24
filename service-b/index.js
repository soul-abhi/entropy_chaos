const express = require('express');
const client = require('prom-client');
const { createCpuSampler, sampleMemoryPercent } = require('./resource-metrics');

const app = express();
app.disable('x-powered-by');
const port = process.env.PORT || 3001;
const TRACE_ID = /^[\w-]{1,100}$/;
const FAILURE_RATE = Math.min(Math.max(Number(process.env.FAILURE_RATE || 0.0), 0), 1);

const register = new client.Registry();
client.collectDefaultMetrics({ register, prefix: 'service_b_' });
register.setDefaultLabels({ service: 'service-b' });

const workerCycles = new client.Counter({
    name: 'service_b_worker_cycles_total',
    help: 'Total worker cycles executed',
    registers: [register],
});

const workRequestCounter = new client.Counter({
    name: 'service_b_work_requests_total',
    help: 'Total /work requests received',
    registers: [register],
});

const workErrorCounter = new client.Counter({
    name: 'service_b_work_errors_total',
    help: 'Total /work errors',
    registers: [register],
});

const workLatencyHistogram = new client.Histogram({
    name: 'service_b_work_latency_ms',
    help: 'Latency of /work endpoint',
    buckets: [10, 25, 50, 100, 200, 500, 1000],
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

const workerLoadGauge = new client.Gauge({
    name: 'service_b_worker_load_score',
    help: 'Synthetic worker load score',
    registers: [register],
});

const sampleCpuPercent = createCpuSampler();

function updateResourceMetrics() {
    const cpuPercent = sampleCpuPercent();
    const memoryPercent = sampleMemoryPercent();

    cpuGauge.set({ service: 'service-b' }, Number(cpuPercent.toFixed(2)));

    // With no memory limit the reading is NaN; keep the last value, not 0%.
    if (Number.isFinite(memoryPercent)) {
        memoryGauge.set({ service: 'service-b' }, Number(memoryPercent.toFixed(2)));
    }
}

function simulateWorkerCycle() {
    workerCycles.inc();
    workerLoadGauge.set(30 + Math.floor(Math.random() * 70));
}

setInterval(() => {
    simulateWorkerCycle();
    updateResourceMetrics();
}, 3000);

updateResourceMetrics();

app.get('/work', async (req, res) => {
    workRequestCounter.inc();

    const header = (name) => {
        const value = req.headers[name];
        return typeof value === 'string' && TRACE_ID.test(value) ? value : 'unknown';
    };
    const traceId = header('x-trace-id');
    const requestId = header('x-request-id');
    const startTime = Date.now();

    // Simulated latency; waiting keeps the event loop free for health checks.
    const workDurationMs = Math.floor(Math.random() * 100) + 10;
    await new Promise((resolve) => setTimeout(resolve, workDurationMs));

    const totalLatencyMs = Date.now() - startTime;
    workLatencyHistogram.observe(totalLatencyMs);

    if (Math.random() < FAILURE_RATE) {
        workErrorCounter.inc();
        return res.status(500).json({
            service: 'service-b',
            ok: false,
            message: 'Simulated work failure',
            workDurationMs,
            totalLatencyMs,
            traceId,
            requestId,
        });
    }

    res.json({
        service: 'service-b',
        ok: true,
        message: 'Work completed',
        workDurationMs,
        totalLatencyMs,
        traceId,
        requestId,
        timestamp: new Date().toISOString(),
    });
});

app.get('/health', (_req, res) => {
    res.json({ status: 'UP', service: 'service-b' });
});

app.get('/metrics', async (_req, res) => {
    res.set('Content-Type', register.contentType);
    res.end(await register.metrics());
});

app.listen(port, () => {
    console.log(`[service-b] listening on port ${port}`);
    console.log(`[service-b] failure rate: ${FAILURE_RATE}`);
});

// Exit at once, so a deleted pod drops its in-flight requests like a crash
// would; that disruption is what the campaign measures.
for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => process.exit(0));
}
