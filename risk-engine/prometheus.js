const METRIC_NAMES = ['latencyMs', 'errorRatePercent', 'cpuPercent', 'memoryPercent', 'requestRate'];

const SIMULATED = { latencyMs: 120, errorRatePercent: 0.2, cpuPercent: 5, memoryPercent: 20, requestRate: 5 };

function buildQueries({ metricPrefix: prefix, serviceLabel }) {
    const selector = `{service="${serviceLabel}"}`;
    return {
        latencyMs: `histogram_quantile(0.95, sum(rate(${prefix}_request_latency_ms_bucket[5m])) by (le))`,
        errorRatePercent:
            `(sum(rate(${prefix}_request_errors_total[1m]))` +
            ` / clamp_min(sum(rate(${prefix}_requests_total[1m])), 0.0001)) * 100`,
        cpuPercent: `avg(app_cpu_usage_percent${selector})`,
        memoryPercent: `avg(app_memory_usage_percent${selector})`,
        requestRate: `sum(rate(${prefix}_requests_total[1m]))`,
        // An instant query is stamped with its evaluation time, so the age of the
        // underlying samples has to be asked for explicitly.
        resourceSampleTime: `min(timestamp(app_cpu_usage_percent${selector}))`,
        requestSampleTime: `min(timestamp(${prefix}_requests_total))`,
    };
}

function createMetricsReader(config, { fetchImpl = fetch, log = console } = {}) {
    async function query(expression) {
        const url = new URL('/api/v1/query', config.prometheusUrl);
        url.searchParams.set('query', expression);
        try {
            const response = await fetchImpl(url, { signal: AbortSignal.timeout(config.queryTimeoutMs) });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
            const body = await response.json();
            const sample = body?.data?.result?.[0]?.value?.[1];
            const value = sample === undefined ? NaN : Number(sample);
            return Number.isFinite(value) ? value : null;
        } catch (error) {
            log.warn(`[risk-engine] Prometheus query failed: ${error.message}`);
            return null;
        }
    }

    async function collect() {
        if (config.metricsSource === 'simulated') {
            const now = Date.now();
            return { values: { ...SIMULATED }, timestamps: Object.fromEntries(METRIC_NAMES.map((n) => [n, now])) };
        }

        const entries = Object.entries(buildQueries(config));
        const results = await Promise.all(entries.map(async ([name, expr]) => [name, await query(expr)]));
        const answers = Object.fromEntries(results);

        const toMillis = (seconds) => (seconds === null ? null : Math.floor(seconds * 1000));
        const requestTime = toMillis(answers.requestSampleTime);
        const resourceTime = toMillis(answers.resourceSampleTime);

        return {
            values: Object.fromEntries(METRIC_NAMES.map((name) => [name, answers[name]])),
            timestamps: {
                latencyMs: requestTime,
                errorRatePercent: requestTime,
                requestRate: requestTime,
                cpuPercent: resourceTime,
                memoryPercent: resourceTime,
            },
        };
    }

    return { collect };
}

module.exports = { createMetricsReader, buildQueries, METRIC_NAMES };
