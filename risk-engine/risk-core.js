const DEFAULT_WEIGHTS = {
    latency: 0.35,
    errorRate: 0.35,
    cpu: 0.2,
    memory: 0.1,
};

const SAFE_THRESHOLD = 40;
const CRITICAL_THRESHOLD = 70;

const WEIGHT_SUM_TOLERANCE = 0.001;

function loadWeights(env) {
    const e = env || {};
    const weights = {
        latency: Number(e.W1 ?? DEFAULT_WEIGHTS.latency),
        errorRate: Number(e.W2 ?? DEFAULT_WEIGHTS.errorRate),
        cpu: Number(e.W3 ?? DEFAULT_WEIGHTS.cpu),
        memory: Number(e.W4 ?? DEFAULT_WEIGHTS.memory),
    };

    return weightWarning(e) === null ? weights : { ...DEFAULT_WEIGHTS };
}

// Returns null if the weights are usable, else why they were rejected. The score
// stays in [0,100] only when weights sum to one.
function weightWarning(env) {
    const e = env || {};
    const values = [
        Number(e.W1 ?? DEFAULT_WEIGHTS.latency),
        Number(e.W2 ?? DEFAULT_WEIGHTS.errorRate),
        Number(e.W3 ?? DEFAULT_WEIGHTS.cpu),
        Number(e.W4 ?? DEFAULT_WEIGHTS.memory),
    ];

    if (!values.every(Number.isFinite)) {
        return 'weight is not a number; using defaults';
    }
    if (values.some((w) => w < 0)) {
        return 'weight is negative; using defaults';
    }

    const sum = values.reduce((total, w) => total + w, 0);
    if (Math.abs(sum - 1) > WEIGHT_SUM_TOLERANCE) {
        return `weights sum to ${sum} instead of 1; using defaults`;
    }

    return null;
}

function normalizeMetrics(raw) {
    return {
        latency: Math.min(raw.latencyMs / 10, 100),
        // Saturates at a 50% error rate.
        errorRate: Math.min(raw.errorRatePercent * 2, 100),
        cpu: Math.min(raw.cpuPercent, 100),
        memory: Math.min(raw.memoryPercent, 100),
    };
}

function calculateRRS(normalized, weights) {
    const w = weights || DEFAULT_WEIGHTS;
    return (
        w.latency * normalized.latency +
        w.errorRate * normalized.errorRate +
        w.cpu * normalized.cpu +
        w.memory * normalized.memory
    );
}

function classifySystem(rrs) {
    if (rrs < SAFE_THRESHOLD) return 'SAFE';
    if (rrs < CRITICAL_THRESHOLD) return 'MODERATE';
    return 'CRITICAL';
}

// MODERATE and CRITICAL both block new experiments; they differ for observability.
function decisionFromState(state) {
    return state === 'SAFE' ? 'ALLOW_CHAOS' : 'BLOCK_CHAOS';
}

module.exports = {
    DEFAULT_WEIGHTS,
    SAFE_THRESHOLD,
    CRITICAL_THRESHOLD,
    loadWeights,
    weightWarning,
    normalizeMetrics,
    calculateRRS,
    classifySystem,
    decisionFromState,
};
