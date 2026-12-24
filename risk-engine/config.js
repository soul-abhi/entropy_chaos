const safety = require('./safety-core');
const { loadWeights, weightWarning } = require('./risk-core');

const NAME = /^[A-Za-z0-9_-]+$/;
const SELECTOR = /^[A-Za-z0-9_./-]+=[A-Za-z0-9_.-]+$/;

function loadConfig(env) {
    const read = (key, fallback, pattern) => {
        const value = env[key] || fallback;
        if (pattern && !pattern.test(value)) throw new Error(`Invalid ${key}: ${value}`);
        return value;
    };
    const positive = (key, fallback) => {
        const value = Number(env[key] ?? fallback);
        if (!Number.isFinite(value) || value <= 0) throw new Error(`Invalid ${key}: ${env[key]}`);
        return value;
    };
    const list = (key, fallback) => (env[key] || fallback).split(',').map((item) => item.trim());

    const targetService = read('TARGET_SERVICE', 'service-a', NAME);
    const targetSelector = read('CHAOS_TARGET_LABEL', `app=${targetService}`, SELECTOR);
    const namespace = read('TARGET_NAMESPACE', 'default', NAME);
    const executionMode = read('EXECUTION_MODE', 'dry-run', /^(dry-run|live)$/);
    const metricsSource = read('METRICS_SOURCE', 'prometheus', /^(prometheus|simulated)$/);

    if (executionMode === 'live' && metricsSource === 'simulated') {
        throw new Error('EXECUTION_MODE=live requires METRICS_SOURCE=prometheus');
    }

    return {
        port: positive('PORT', 3002),
        prometheusUrl: read('PROMETHEUS_URL', 'http://prometheus:9090'),
        targetService,
        targetSelector,
        namespace,
        executionMode,
        metricsSource,
        metricPrefix: read('METRIC_PREFIX', targetService.replace(/-/g, '_'), NAME),
        serviceLabel: read('SERVICE_LABEL', targetService, NAME),
        checkIntervalMs: positive('CHECK_INTERVAL_MS', 30000),
        queryTimeoutMs: positive('QUERY_TIMEOUT_MS', 5000),
        recoveryTimeoutMs: positive('RECOVERY_TIMEOUT_MS', 120000),
        kubernetesTimeoutMs: positive('KUBECTL_TIMEOUT_MS', 10000),
        stateConfigMap: read('STATE_CONFIGMAP', 'risk-engine-state', NAME),
        limits: safety.loadSafetyLimits(env),
        allowedSelectors: list('ALLOWED_SELECTORS', targetSelector),
        allowedNamespaces: list('ALLOWED_NAMESPACES', namespace),
        allowedWorkloadTypes: list('ALLOWED_WORKLOAD_TYPES', 'deployment'),
        weights: loadWeights(env),
        weightProblem: weightWarning(env),
    };
}

module.exports = { loadConfig };
