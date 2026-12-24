const { loadConfig } = require('./config');
const { createMetricsReader } = require('./prometheus');
const { createK8sClient } = require('./k8s-client');
const { createStateStore } = require('./state-store');
const { createController } = require('./controller');
const { createServer } = require('./server');
const engineMetrics = require('./metrics');

const config = loadConfig(process.env);
const metricsReader = createMetricsReader(config);
const k8s = createK8sClient({ namespace: config.namespace, timeoutMs: config.kubernetesTimeoutMs });
const store = createStateStore(k8s, config.stateConfigMap);
const controller = createController({ config, metricsReader, k8s, store });
const metrics = engineMetrics.createMetrics();

async function tick() {
    try {
        const decision = await controller.runCycle();
        if (decision) engineMetrics.record(metrics, decision);
    } catch (error) {
        console.error(`[risk-engine] cycle failed: ${error.message}`);
    }
}

const server = createServer({ controller, store, metrics });
server.listen(config.port, () => {
    console.log(`[risk-engine] listening on port ${config.port}`);
    console.log(`[risk-engine] mode=${config.executionMode} metrics=${config.metricsSource}` +
        ` target=${config.targetSelector} namespace=${config.namespace} interval=${config.checkIntervalMs}ms`);
    console.log(`[risk-engine] limits=${JSON.stringify(config.limits)} weights=${JSON.stringify(config.weights)}`);
    if (config.weightProblem) console.warn(`[risk-engine] WARNING: ${config.weightProblem}`);

    tick();
    setInterval(tick, config.checkIntervalMs);
});

for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, () => process.exit(0));
}
