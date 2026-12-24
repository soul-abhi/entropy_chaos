const test = require('node:test');
const assert = require('node:assert/strict');

const { createMetrics, record, render, classifyAction } = require('../metrics');

test('classifyAction maps every chaos outcome onto a counter', () => {
    assert.equal(classifyAction('EVICTED_POD:service-a-abc:recovered'), 'evicted');
    assert.equal(classifyAction('DRY_RUN_WOULD_EVICT:service-a-abc'), 'simulated');
    assert.equal(classifyAction('SKIPPED_COOLDOWN'), 'cooldown_skip');
    assert.equal(classifyAction('SKIPPED'), 'blocked');
    assert.equal(classifyAction('BLOCKED_OBSERVABILITY_LOSS'), 'blocked');
    assert.equal(classifyAction('BLOCKED_SAFETY:ERROR_RATE_EXCEEDED'), 'blocked');
    assert.equal(classifyAction('BLOCKED_PDB_LIMIT'), 'blocked');
    assert.equal(classifyAction('FAILED'), 'failed');
});

test('a no-traffic cycle counts as blocked', () => {
    const metrics = createMetrics();
    record(metrics, {
        rrs: null,
        systemState: 'UNKNOWN',
        decision: 'BLOCK_CHAOS',
        chaosAction: 'BLOCKED_SAFETY:ZERO_TRAFFIC',
        rawMetrics: { latencyMs: 0, errorRatePercent: 0, cpuPercent: 1, memoryPercent: 20 },
    });

    assert.equal(metrics.actions.blocked, 1);
});

test('observation only includes known metrics', () => {
    const metrics = createMetrics();
    record(metrics, {
        rrs: 25.5,
        systemState: 'SAFE',
        decision: 'ALLOW_CHAOS',
        chaosAction: 'DRY_RUN_WOULD_EVICT:service-a-xyz',
        rawMetrics: { latencyMs: 120, errorRatePercent: 0.2, cpuPercent: 5, memoryPercent: 20 },
    });

    const output = render(metrics);
    assert.match(output, /risk_engine_observation\{metric="latencyMs"\} 120/);
    assert.match(output, /risk_engine_observation\{metric="errorRatePercent"\} 0.2/);
    assert.match(output, /risk_engine_observation\{metric="cpuPercent"\} 5/);
    assert.match(output, /risk_engine_observation\{metric="memoryPercent"\} 20/);
});

test('fail-closed cycle keeps previous observation', () => {
    const metrics = createMetrics();
    record(metrics, {
        rrs: 30,
        systemState: 'SAFE',
        decision: 'ALLOW_CHAOS',
        chaosAction: 'DRY_RUN_WOULD_EVICT:service-a-1',
        rawMetrics: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 30 },
    });
    record(metrics, {
        rrs: null,
        systemState: 'UNKNOWN',
        decision: 'BLOCK_CHAOS',
        chaosAction: 'BLOCKED_OBSERVABILITY_LOSS',
        rawMetrics: { latencyMs: null, errorRatePercent: null, cpuPercent: null, memoryPercent: null },
    });

    const output = render(metrics);
    assert.match(output, /risk_engine_observation\{metric="latencyMs"\} 100/);
    assert.match(output, /risk_engine_observation\{metric="errorRatePercent"\} 1/);
});