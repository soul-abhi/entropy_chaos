const http = require('http');
const engineMetrics = require('./metrics');

function createServer({ controller, store, metrics }) {
    const json = (res, status, body) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(body));
    };

    const routes = {
        '/health': (res) => json(res, 200, { status: 'UP', service: 'risk-engine' }),
        '/decision': (res) => json(res, 200, controller.getLastDecision()),
        '/safety': (res) => json(res, 200, controller.getLastDecision().safetyEvaluation
            || { evaluatedAt: null, allowed: false, reasons: ['NOT_EVALUATED_YET'] }),
        '/experiments': async (res) => {
            try {
                json(res, 200, (await store.load()).experiments);
            } catch (error) {
                console.error(`[risk-engine] /experiments: ${error.message}`);
                json(res, 503, { error: 'experiment history unavailable' });
            }
        },
        '/metrics': (res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
            res.end(engineMetrics.render(metrics));
        },
    };

    return http.createServer((req, res) => {
        const path = (req.url || '').split('?')[0];
        if (req.method !== 'GET') json(res, 405, { error: 'method not allowed' });
        else if (Object.hasOwn(routes, path)) routes[path](res);
        else json(res, 404, { error: 'not found' });
    });
}

module.exports = { createServer };
