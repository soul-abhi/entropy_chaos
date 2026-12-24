const test = require('node:test');
const assert = require('node:assert/strict');

const { createController } = require('../controller');
const { createStateStore } = require('../state-store');
const { loadConfig } = require('../config');
const { METRIC_NAMES } = require('../prometheus');

const silent = { log() {}, warn() {}, error() {} };

const pod = (name, { ready = true, terminating = false, age = 0 } = {}) => ({
    metadata: {
        name,
        creationTimestamp: new Date(1000000 - age).toISOString(),
        ...(terminating && { deletionTimestamp: new Date().toISOString() }),
    },
    status: { conditions: [{ type: 'Ready', status: ready ? 'True' : 'False' }] },
});

function harness({ env = {}, values = {}, replacement = true, evictStatus, stored, failures = {} } = {}) {
    const config = loadConfig({ EXECUTION_MODE: 'live', RECOVERY_TIMEOUT_MS: '30', ...env });
    let pods = [pod('old', { age: 500 }), pod('new')];
    let configMap = { metadata: { name: 'risk-engine-state', resourceVersion: '1' } };
    if (stored !== undefined) configMap.data = { state: stored };
    const evicted = [];

    const fail = (operation) => {
        if (failures[operation]) throw new Error(`${operation} failed`);
    };
    const k8s = {
        getDeployment: async () => {
            fail('getDeployment');
            return { spec: { replicas: 2 }, status: { readyReplicas: 2 } };
        },
        listPods: async () => ({ items: pods }),
        evictPod: async (name) => {
            if (evictStatus) throw Object.assign(new Error('refused'), { statusCode: evictStatus });
            evicted.push(name);
            // The evicted pod lingers, still Ready, while it shuts down.
            pods = [pod(name, { terminating: true }), pod('new'), ...(replacement ? [pod('fresh')] : [])];
        },
        getConfigMap: async () => {
            fail('getConfigMap');
            return structuredClone(configMap);
        },
        replaceConfigMap: async (_name, next) => {
            fail('replaceConfigMap');
            configMap = structuredClone(next);
        },
    };
    const metricsReader = {
        collect: async () => ({
            values: { latencyMs: 100, errorRatePercent: 1, cpuPercent: 10, memoryPercent: 20, requestRate: 5, ...values },
            timestamps: Object.fromEntries(METRIC_NAMES.map((n) => [n, Date.now()])),
        }),
    };

    const controller = createController({
        config, metricsReader, k8s, store: createStateStore(k8s, config.stateConfigMap), log: silent, pollMs: 5,
    });
    const settle = () => {
        pods = pods.filter((p) => !p.metadata.deletionTimestamp);
    };
    return { controller, evicted, settle, state: () => JSON.parse(configMap.data.state) };
}

test('a healthy cycle evicts the oldest pod and confirms recovery', async () => {
    const { controller, evicted, settle, state } = harness();
    const decision = await controller.runCycle();

    assert.equal(decision.chaosAction, 'EVICTED_POD:old:recovered');
    assert.deepEqual(evicted, ['old']);
    assert.equal(state().experiments[0].recoveryConfirmed, true);
    settle();
    assert.equal((await controller.runCycle()).chaosAction, 'SKIPPED_COOLDOWN');
});

test('a terminating pod does not count as recovery', async () => {
    const { controller } = harness({ replacement: false });
    assert.equal((await controller.runCycle()).chaosAction, 'EVICTED_POD:old:recovery_timeout');
});

test('dry run never evicts', async () => {
    const { controller, evicted } = harness({ env: { EXECUTION_MODE: 'dry-run' } });
    assert.equal((await controller.runCycle()).chaosAction, 'DRY_RUN_WOULD_EVICT:old');
    assert.deepEqual(evicted, []);
});

for (const [name, options, reason] of [
    ['state cannot be read', { failures: { getConfigMap: true } }, 'STATE_UNAVAILABLE'],
    ['state is corrupt', { stored: '{not json' }, 'STATE_UNAVAILABLE'],
    ['state has the wrong shape', { stored: '[]' }, 'STATE_UNAVAILABLE'],
    ['deployment cannot be read', { failures: { getDeployment: true } }, 'REPLICA_STATUS_UNAVAILABLE'],
    ['there is no traffic', { values: { requestRate: 0 } }, 'ZERO_TRAFFIC'],
]) {
    test(`nothing is evicted when ${name}`, async () => {
        const { controller, evicted } = harness(options);
        const decision = await controller.runCycle();

        assert.equal(decision.decision, 'BLOCK_CHAOS');
        assert.equal(decision.chaosAction, `BLOCKED_SAFETY:${reason}`);
        assert.deepEqual(evicted, []);
    });
}

test('nothing is evicted when the experiment cannot be recorded', async () => {
    const { controller, evicted } = harness({ failures: { replaceConfigMap: true } });
    assert.equal((await controller.runCycle()).chaosAction, 'FAILED');
    assert.deepEqual(evicted, []);
});

test('missing metrics fail closed', async () => {
    const { controller, evicted } = harness({ values: { latencyMs: null } });
    assert.equal((await controller.runCycle()).chaosAction, 'BLOCKED_OBSERVABILITY_LOSS');
    assert.deepEqual(evicted, []);
});

test('a disruption budget refusal is reported as blocked', async () => {
    const { controller } = harness({ evictStatus: 429 });
    assert.equal((await controller.runCycle()).chaosAction, 'BLOCKED_PDB_LIMIT');
});

test('a degraded system is skipped on risk score', async () => {
    const { controller } = harness({ values: { errorRatePercent: 50, latencyMs: 900 } });
    assert.equal((await controller.runCycle()).chaosAction, 'SKIPPED');
});

test('live mode refuses simulated metrics', () => {
    assert.throws(() => loadConfig({ EXECUTION_MODE: 'live', METRICS_SOURCE: 'simulated' }), /requires/);
    assert.throws(() => loadConfig({ TARGET_SERVICE: 'x"} or vector(1)' }), /TARGET_SERVICE/);
});
