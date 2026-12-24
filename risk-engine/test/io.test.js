const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createK8sClient } = require('../k8s-client');
const { createMetricsReader } = require('../prometheus');
const { createServer } = require('../server');
const { createMetrics } = require('../metrics');
const { loadConfig } = require('../config');

test('the Kubernetes token is not sent without a CA to verify the server', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sa-'));
    fs.writeFileSync(path.join(dir, 'token'), 'test-token');
    const client = createK8sClient({ namespace: 'default', serviceAccountPath: dir });
    await assert.rejects(client.listPods('app=x'), /ca\.crt/);
    fs.rmSync(dir, { recursive: true });
});

test('metric age comes from sample timestamps, not query time', async () => {
    const reader = createMetricsReader(loadConfig({}), {
        fetchImpl: async (url) => {
            const query = url.searchParams.get('query');
            const value = query.startsWith('min(timestamp(') ? '100' : '7';
            return { ok: true, json: async () => ({ data: { result: [{ value: [999999, value] }] } }) };
        },
    });
    const { values, timestamps } = await reader.collect();
    assert.equal(values.latencyMs, 7);
    assert.equal(timestamps.latencyMs, 100000);
});

test('a failed or empty query yields null', async () => {
    const reader = createMetricsReader(loadConfig({}), {
        log: { warn() {} },
        fetchImpl: async () => ({ ok: false, status: 500 }),
    });
    assert.equal((await reader.collect()).values.cpuPercent, null);
});

test('the server is read-only and hides errors', async (t) => {
    const server = createServer({
        controller: { getLastDecision: () => ({ safetyEvaluation: null }) },
        store: { load: async () => { throw new Error('secret internal detail'); } },
        metrics: createMetrics(),
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    t.mock.method(console, 'error', () => {});

    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/health`, { method: 'POST' })).status, 405);
    assert.equal((await fetch(`${base}/constructor`)).status, 404);

    const failed = await fetch(`${base}/experiments`);
    assert.equal(failed.status, 503);
    assert.doesNotMatch(await failed.text(), /secret/);
});
