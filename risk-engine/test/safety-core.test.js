const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_SAFETY_LIMITS, BLOCK_REASONS, loadSafetyLimits, evaluateSafety } = require('../safety-core');
const { METRIC_NAMES } = require('../prometheus');

const NOW = 10_000_000;

const config = {
    limits: DEFAULT_SAFETY_LIMITS,
    recoveryTimeoutMs: 120000,
    targetSelector: 'app=service-a',
    namespace: 'default',
    allowedSelectors: ['app=service-a'],
    allowedNamespaces: ['default'],
    allowedWorkloadTypes: ['deployment'],
};

function input(overrides = {}) {
    const values = {
        latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20, requestRate: 5,
        ...overrides.values,
    };
    return {
        now: NOW,
        config: { ...config, ...overrides.config },
        metrics: {
            values,
            timestamps: { ...Object.fromEntries(METRIC_NAMES.map((n) => [n, NOW])), ...overrides.timestamps },
        },
        replicas: 'replicas' in overrides ? overrides.replicas : { ready: 2, desired: 2, terminating: 0 },
        state: 'state' in overrides ? overrides.state : { lastChaosAt: 0, experiments: [] },
    };
}

const reasonsFor = (overrides) => evaluateSafety(input(overrides)).reasons;
const experiment = (ageMs, extra) => ({ startTime: NOW - ageMs, status: 'completed', ...extra });
const history = (...experiments) => ({ state: { lastChaosAt: 0, experiments } });

test('a healthy system is allowed', () => {
    assert.deepEqual(reasonsFor(), []);
});

test('each hard limit blocks on its own', () => {
    for (const [values, reason] of [
        [{ errorRatePercent: 11 }, BLOCK_REASONS.ERROR_RATE_EXCEEDED],
        [{ latencyMs: 2001 }, BLOCK_REASONS.LATENCY_EXCEEDED],
        [{ cpuPercent: 91 }, BLOCK_REASONS.CPU_EXCEEDED],
        [{ memoryPercent: 91 }, BLOCK_REASONS.MEMORY_EXCEEDED],
    ]) {
        assert.deepEqual(reasonsFor({ values }), [reason]);
    }
});

test('missing, invalid and stale metrics block', () => {
    assert.ok(reasonsFor({ values: { cpuPercent: null } }).includes('METRICS_INCOMPLETE'));
    assert.ok(reasonsFor({ values: { cpuPercent: -1 } }).includes('METRICS_INVALID'));
    assert.deepEqual(reasonsFor({ timestamps: { cpuPercent: NOW - 40000 } }), ['METRICS_STALE']);
    assert.deepEqual(reasonsFor({ timestamps: { cpuPercent: null } }), ['METRICS_STALE']);
});

test('an idle system blocks', () => {
    assert.deepEqual(reasonsFor({ values: { requestRate: 0 } }), ['ZERO_TRAFFIC']);
});

test('unreadable cluster data blocks', () => {
    assert.deepEqual(reasonsFor({ replicas: null }), ['REPLICA_STATUS_UNAVAILABLE']);
    assert.deepEqual(reasonsFor({ state: null }), ['STATE_UNAVAILABLE']);
});

test('unhealthy replicas block', () => {
    assert.deepEqual(reasonsFor({ replicas: { ready: 1, desired: 2, terminating: 0 } }), ['INSUFFICIENT_REPLICAS']);
    assert.deepEqual(reasonsFor({ replicas: { ready: 2, desired: 2, terminating: 1 } }), ['REPLICAS_NOT_READY']);
});

test('a running experiment blocks, an abandoned one does not', () => {
    assert.deepEqual(reasonsFor(history(experiment(1000, { status: 'running' }))), ['EXPERIMENT_IN_PROGRESS']);
    assert.deepEqual(reasonsFor(history(experiment(600000, { status: 'running' }))), []);
});

test('the hourly budget is enforced', () => {
    const experiments = Array.from({ length: 10 }, (_, i) => experiment(1000 * (i + 1)));
    assert.deepEqual(reasonsFor(history(...experiments)), ['EXPERIMENT_BUDGET_EXHAUSTED']);
    assert.deepEqual(reasonsFor(history(experiment(7200000))), []);
});

test('cooldown blocks until it expires', () => {
    assert.deepEqual(reasonsFor({ state: { lastChaosAt: NOW - 1000, experiments: [] } }), ['COOLDOWN_ACTIVE']);
    assert.deepEqual(reasonsFor({ state: { lastChaosAt: NOW - 90000, experiments: [] } }), []);
});

test('an unrecovered eviction blocks; a later dry run does not hide it', () => {
    const failed = experiment(200000, { action: 'EVICTED_POD', recoveryConfirmed: false });
    const simulated = experiment(100000, { action: 'SIMULATED_EVICTION' });
    assert.deepEqual(reasonsFor(history(failed, simulated)), ['PREVIOUS_EXPERIMENT_NOT_RECOVERED']);
});

test('targets outside the allow lists block', () => {
    assert.deepEqual(reasonsFor({ config: { allowedSelectors: ['app=other'] } }), ['TARGET_NOT_AUTHORIZED']);
    assert.deepEqual(reasonsFor({ config: { allowedNamespaces: ['other'] } }), ['NAMESPACE_NOT_AUTHORIZED']);
    assert.deepEqual(reasonsFor({ config: { allowedWorkloadTypes: ['job'] } }), ['WORKLOAD_TYPE_NOT_ALLOWED']);
});

test('limits come from the environment and reject bad values', () => {
    assert.equal(loadSafetyLimits({ SAFETY_COOLDOWN_MS: '5' }).cooldownMs, 5);
    for (const bad of ['abc', '-1', '']) {
        assert.throws(() => loadSafetyLimits({ SAFETY_COOLDOWN_MS: bad }), /SAFETY_COOLDOWN_MS/);
    }
});
