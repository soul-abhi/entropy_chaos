const { randomUUID } = require('crypto');
const { normalizeMetrics, calculateRRS, classifySystem, decisionFromState } = require('./risk-core');
const { BLOCK_REASONS, evaluateSafety } = require('./safety-core');

const SCORED = ['latencyMs', 'errorRatePercent', 'cpuPercent', 'memoryPercent'];

const isReady = (pod) =>
    pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') ?? false;
const isTerminating = (pod) => Boolean(pod.metadata?.deletionTimestamp);
const readyPods = (list) => (list.items || []).filter((pod) => isReady(pod) && !isTerminating(pod));

function createController({
    config,
    metricsReader,
    k8s,
    store,
    log = console,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pollMs = 1000,
}) {
    let running = false;
    let lastDecision = {
        timestamp: null,
        rawMetrics: null,
        normalizedMetrics: null,
        rrs: null,
        systemState: 'UNKNOWN',
        decision: 'BLOCK_CHAOS',
        chaosAction: 'SKIPPED',
        safetyEvaluation: null,
    };

    async function attempt(label, read) {
        try {
            return await read();
        } catch (error) {
            log.error(`[risk-engine] ${label} unavailable: ${error.message}`);
            return null;
        }
    }

    async function readReplicas() {
        const [deployment, pods] = await Promise.all([
            k8s.getDeployment(config.targetService),
            k8s.listPods(config.targetSelector),
        ]);
        return {
            ready: deployment.status?.readyReplicas || 0,
            desired: deployment.spec?.replicas || 0,
            terminating: (pods.items || []).filter(isTerminating).length,
        };
    }

    async function waitForRecovery(evictedPod, desired) {
        const deadline = Date.now() + config.recoveryTimeoutMs;
        do {
            const pods = await attempt('pod list', () => k8s.listPods(config.targetSelector));
            const healthy = pods ? readyPods(pods).filter((p) => p.metadata.name !== evictedPod).length : 0;
            if (healthy >= desired) return true;
            await sleep(pollMs);
        } while (Date.now() < deadline);
        return false;
    }

    async function inject(desiredReplicas) {
        const candidates = readyPods(await k8s.listPods(config.targetSelector));
        if (candidates.length === 0) throw new Error(`no ready pod matches ${config.targetSelector}`);
        candidates.sort((a, b) =>
            Date.parse(a.metadata.creationTimestamp) - Date.parse(b.metadata.creationTimestamp));
        const pod = candidates[0].metadata.name;

        const id = randomUUID();
        const startTime = Date.now();
        // Recorded before acting: if the state cannot be written, nothing is evicted.
        await store.update((state) => {
            state.lastChaosAt = startTime;
            state.experiments.push({ id, startTime, status: 'running', mode: config.executionMode, targetPod: pod });
        });

        const finish = async (outcome) => {
            try {
                await store.update((state) => {
                    const record = state.experiments.find((e) => e.id === id);
                    if (record) Object.assign(record, outcome, { endTime: Date.now() });
                });
            } catch (error) {
                log.error(`[risk-engine] could not record the outcome: ${error.message}`);
            }
        };

        if (config.executionMode === 'dry-run') {
            await finish({ status: 'dry-run', action: 'SIMULATED_EVICTION' });
            return `DRY_RUN_WOULD_EVICT:${pod}`;
        }

        try {
            await k8s.evictPod(pod);
        } catch (error) {
            // 429 is the API's answer when a PodDisruptionBudget forbids the eviction.
            const blocked = error.statusCode === 429;
            await finish({ status: blocked ? 'blocked' : 'failed', error: error.message });
            if (blocked) return 'BLOCKED_PDB_LIMIT';
            throw error;
        }

        const recovered = await waitForRecovery(pod, desiredReplicas);
        await finish({ status: 'completed', action: 'EVICTED_POD', recoveryConfirmed: recovered });
        return `EVICTED_POD:${pod}:${recovered ? 'recovered' : 'recovery_timeout'}`;
    }

    async function decide() {
        const metrics = await metricsReader.collect();
        const rawMetrics = metrics.values;

        // Fail closed: no metrics means no chaos.
        if (SCORED.some((name) => rawMetrics[name] === null)) {
            return {
                rawMetrics,
                normalizedMetrics: null,
                rrs: null,
                systemState: 'UNKNOWN',
                decision: 'BLOCK_CHAOS',
                chaosAction: 'BLOCKED_OBSERVABILITY_LOSS',
                safetyEvaluation: {
                    allowed: false,
                    reasons: [BLOCK_REASONS.METRICS_INCOMPLETE],
                    details: {},
                    evaluatedAt: new Date().toISOString(),
                },
            };
        }

        const normalizedMetrics = normalizeMetrics(rawMetrics);
        const rrs = calculateRRS(normalizedMetrics, config.weights);
        const systemState = classifySystem(rrs);

        const [replicas, state] = await Promise.all([
            attempt('replica status', readReplicas),
            attempt('experiment state', () => store.load()),
        ]);
        const safetyEvaluation = evaluateSafety({ metrics, replicas, state, config });

        // Both the risk score and the safety controller must allow.
        const riskAllows = decisionFromState(systemState) === 'ALLOW_CHAOS';
        const allowed = riskAllows && safetyEvaluation.allowed;

        let chaosAction;
        if (allowed) {
            chaosAction = await attempt('chaos injection', () => inject(replicas.desired)) ?? 'FAILED';
        } else if (!riskAllows) {
            chaosAction = 'SKIPPED';
        } else if (safetyEvaluation.reasons.join() === BLOCK_REASONS.COOLDOWN_ACTIVE) {
            chaosAction = 'SKIPPED_COOLDOWN';
        } else {
            chaosAction = `BLOCKED_SAFETY:${safetyEvaluation.reasons.join(',')}`;
        }

        return {
            rawMetrics,
            normalizedMetrics,
            rrs: Number(rrs.toFixed(2)),
            systemState,
            decision: allowed ? 'ALLOW_CHAOS' : 'BLOCK_CHAOS',
            chaosAction,
            safetyEvaluation,
        };
    }

    // Returns null when the previous cycle is still running.
    async function runCycle() {
        if (running) return null;
        running = true;
        try {
            lastDecision = { timestamp: new Date().toISOString(), ...(await decide()) };
            const { systemState, rrs, decision, chaosAction, safetyEvaluation, rawMetrics } = lastDecision;
            log.log(
                `[risk-engine] cycle state=${systemState} rrs=${rrs ?? '-'} decision=${decision}` +
                ` action=${chaosAction} reasons=${safetyEvaluation.reasons.join(',') || '-'}` +
                ` metrics=${JSON.stringify(rawMetrics)}`
            );
            return lastDecision;
        } finally {
            running = false;
        }
    }

    return { runCycle, getLastDecision: () => lastDecision };
}

module.exports = { createController };
