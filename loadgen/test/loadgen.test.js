const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { createStats, record, summarise, sendRequest } = require('../stats');

async function serve(t, handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
        server.closeAllConnections();
        server.close();
    });
    return `http://127.0.0.1:${server.address().port}`;
}

function collect(url, timeoutMs) {
    const results = [];
    sendRequest(url, timeoutMs, (result) => results.push(result));
    return new Promise((resolve) => setTimeout(() => resolve(results), 300));
}

test('a timed-out request is counted once', async (t) => {
    const results = await collect(await serve(t, () => {}), 50);
    assert.equal(results.length, 1);
    assert.equal(results[0].errorType, 'timeout');
});

test('a dropped connection is a transport error', async (t) => {
    const results = await collect(await serve(t, (req) => req.socket.destroy()), 1000);
    assert.equal(results.length, 1);
    assert.equal(results[0].errorType, 'transport');
});

test('a reply reports its status once', async (t) => {
    const results = await collect(await serve(t, (_req, res) => res.writeHead(502).end()), 1000);
    assert.deepEqual(results.map((r) => r.statusCode), [502]);
});

test('4xx responses are not counted as failures', () => {
    const stats = createStats(1);
    for (const statusCode of [200, 200, 404, 500]) record(stats, { statusCode, durationMs: 100 });

    const summary = summarise(stats);
    assert.equal(summary.total, 4);
    assert.equal(summary.clientErrors, 1);
    assert.equal(summary.failureRatePercent, 25);
    assert.ok(Math.abs(summary.p50Ms - 100) < 1);
    assert.equal(summary.latencyHistogram, undefined);
});

test('an empty window has no latency figures', () => {
    const summary = summarise(createStats(0));
    assert.equal(summary.p95Ms, null);
    assert.equal(summary.failureRatePercent, null);
});
