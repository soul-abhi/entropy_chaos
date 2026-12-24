// Fail-closed safety controller: hard limits that veto chaos regardless of the
// risk score. Anything it cannot verify counts as unsafe.

const { METRIC_NAMES } = require('./prometheus');

const HOUR_MS = 3600000;

const DEFAULT_SAFETY_LIMITS = {
    // Raw units. Breaching any one of these blocks chaos.
    maxErrorRatePercent: 10,
    maxLatencyMs: 2000,
    maxCpuPercent: 90,
    maxMemoryPercent: 90,

    maxMetricAgeMs: 30000,
    minReplicasReady: 2,
    maxConcurrentExperiments: 1,
    experimentBudgetPerHour: 10,
    cooldownMs: 90000,
};

const ENV_NAMES = {
    maxErrorRatePercent: 'SAFETY_MAX_ERROR_RATE_PERCENT',
    maxLatencyMs: 'SAFETY_MAX_LATENCY_MS',
    maxCpuPercent: 'SAFETY_MAX_CPU_PERCENT',
    maxMemoryPercent: 'SAFETY_MAX_MEMORY_PERCENT',
    maxMetricAgeMs: 'SAFETY_MAX_METRIC_AGE_MS',
    minReplicasReady: 'SAFETY_MIN_REPLICAS_READY',
    maxConcurrentExperiments: 'SAFETY_MAX_CONCURRENT_EXPERIMENTS',
    experimentBudgetPerHour: 'SAFETY_EXPERIMENT_BUDGET_PER_HOUR',
    cooldownMs: 'SAFETY_COOLDOWN_MS',
};

const BLOCK_REASONS = Object.fromEntries([
    'METRICS_INCOMPLETE',
    'METRICS_INVALID',
    'METRICS_STALE',
    'ZERO_TRAFFIC',
    'ERROR_RATE_EXCEEDED',
    'LATENCY_EXCEEDED',
    'CPU_EXCEEDED',
    'MEMORY_EXCEEDED',
    'REPLICA_STATUS_UNAVAILABLE',
    'INSUFFICIENT_REPLICAS',
    'REPLICAS_NOT_READY',
    'STATE_UNAVAILABLE',
    'EXPERIMENT_IN_PROGRESS',
    'EXPERIMENT_BUDGET_EXHAUSTED',
    'COOLDOWN_ACTIVE',
    'PREVIOUS_EXPERIMENT_NOT_RECOVERED',
    'TARGET_NOT_AUTHORIZED',
    'NAMESPACE_NOT_AUTHORIZED',
    'WORKLOAD_TYPE_NOT_ALLOWED',
].map((reason) => [reason, reason]));

const CEILINGS = [
    ['errorRatePercent', 'maxErrorRatePercent', BLOCK_REASONS.ERROR_RATE_EXCEEDED],
    ['latencyMs', 'maxLatencyMs', BLOCK_REASONS.LATENCY_EXCEEDED],
    ['cpuPercent', 'maxCpuPercent', BLOCK_REASONS.CPU_EXCEEDED],
    ['memoryPercent', 'maxMemoryPercent', BLOCK_REASONS.MEMORY_EXCEEDED],
];

function loadSafetyLimits(env = {}) {
    const limits = { ...DEFAULT_SAFETY_LIMITS };
    for (const [key, name] of Object.entries(ENV_NAMES)) {
        if (env[name] === undefined) continue;
        const value = Number(env[name]);
        if (env[name] === '' || !Number.isFinite(value) || value < 0) {
            throw new Error(`Invalid safety limit ${name}: ${env[name]}`);
        }
        limits[key] = value;
    }
    return limits;
}

function checkMetrics(metrics, limits, now, block) {
    for (const name of METRIC_NAMES) {
        const value = metrics.values[name];
        const sampledAt = metrics.timestamps[name];

        if (value === null || value === undefined) block(BLOCK_REASONS.METRICS_INCOMPLETE, { metric: name });
        else if (!Number.isFinite(value) || value < 0) block(BLOCK_REASONS.METRICS_INVALID, { metric: name });

        if (!Number.isFinite(sampledAt) || now - sampledAt > limits.maxMetricAgeMs) {
            block(BLOCK_REASONS.METRICS_STALE, { metric: name });
        }
    }

    if (metrics.values.requestRate === 0) block(BLOCK_REASONS.ZERO_TRAFFIC);

    for (const [metric, limit, reason] of CEILINGS) {
        if (metrics.values[metric] > limits[limit]) {
            block(reason, { value: metrics.values[metric], limit: limits[limit] });
        }
    }
}

function checkReplicas(replicas, limits, block) {
    if (!replicas) {
        block(BLOCK_REASONS.REPLICA_STATUS_UNAVAILABLE);
        return;
    }
    if (replicas.ready < limits.minReplicasReady) {
        block(BLOCK_REASONS.INSUFFICIENT_REPLICAS, { ready: replicas.ready, required: limits.minReplicasReady });
    }
    if (replicas.terminating > 0) {
        block(BLOCK_REASONS.REPLICAS_NOT_READY, { terminating: replicas.terminating });
    }
}

function checkHistory(state, limits, now, maxRunMs, block) {
    if (!state) {
        block(BLOCK_REASONS.STATE_UNAVAILABLE);
        return;
    }

    // A "running" record older than any experiment can last was left by a
    // crash; the replica checks cover whether the target recovered.
    const running = state.experiments.filter((e) => e.status === 'running' && now - e.startTime < maxRunMs);
    if (running.length >= limits.maxConcurrentExperiments) {
        block(BLOCK_REASONS.EXPERIMENT_IN_PROGRESS, { active: running.length });
    }

    const recent = state.experiments.filter((e) => now - e.startTime < HOUR_MS);
    if (recent.length >= limits.experimentBudgetPerHour) {
        block(BLOCK_REASONS.EXPERIMENT_BUDGET_EXHAUSTED, { count: recent.length });
    }

    if (now - state.lastChaosAt < limits.cooldownMs) {
        block(BLOCK_REASONS.COOLDOWN_ACTIVE, { remainingMs: limits.cooldownMs - (now - state.lastChaosAt) });
    }

    // Only real evictions gate recovery.
    const lastEviction = recent.filter((e) => e.action === 'EVICTED_POD').at(-1);
    if (lastEviction && lastEviction.recoveryConfirmed !== true) {
        block(BLOCK_REASONS.PREVIOUS_EXPERIMENT_NOT_RECOVERED);
    }
}

function evaluateSafety({ metrics, replicas, state, config, now = Date.now() }) {
    const reasons = new Set();
    const details = {};
    const block = (reason, detail = {}) => {
        reasons.add(reason);
        details[reason] ??= detail;
    };

    checkMetrics(metrics, config.limits, now, block);
    checkReplicas(replicas, config.limits, block);
    checkHistory(state, config.limits, now, config.recoveryTimeoutMs + 60000, block);

    if (!config.allowedSelectors.includes(config.targetSelector)) block(BLOCK_REASONS.TARGET_NOT_AUTHORIZED);
    if (!config.allowedNamespaces.includes(config.namespace)) block(BLOCK_REASONS.NAMESPACE_NOT_AUTHORIZED);
    if (!config.allowedWorkloadTypes.includes('deployment')) block(BLOCK_REASONS.WORKLOAD_TYPE_NOT_ALLOWED);

    return {
        allowed: reasons.size === 0,
        reasons: [...reasons],
        details,
        evaluatedAt: new Date(now).toISOString(),
    };
}

module.exports = { DEFAULT_SAFETY_LIMITS, BLOCK_REASONS, loadSafetyLimits, evaluateSafety };
