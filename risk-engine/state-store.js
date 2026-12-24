// Cooldown and experiment history, persisted in one ConfigMap so they survive
// restarts. The ConfigMap is created by the manifests, so no create right is needed.

const KEY = 'state';
const HISTORY_LIMIT = 200;

// Anything unreadable throws: treating it as empty history would lift the
// cooldown, budget and recovery limits.
function parseState(configMap) {
    const raw = configMap?.data?.[KEY];
    if (raw === undefined) return { lastChaosAt: 0, experiments: [] };

    const state = JSON.parse(raw);
    if (!Number.isFinite(state?.lastChaosAt) || !Array.isArray(state.experiments)) {
        throw new Error('stored state is malformed');
    }
    return state;
}

function createStateStore(k8s, name) {
    async function load() {
        return parseState(await k8s.getConfigMap(name));
    }

    // The fetched resourceVersion is sent back, so a concurrent writer causes a
    // conflict instead of being overwritten.
    async function update(mutate) {
        const configMap = await k8s.getConfigMap(name);
        const state = parseState(configMap);
        mutate(state);
        state.experiments = state.experiments.slice(-HISTORY_LIMIT);
        await k8s.replaceConfigMap(name, {
            ...configMap,
            data: { ...configMap.data, [KEY]: JSON.stringify(state) },
        });
    }

    return { load, update };
}

module.exports = { createStateStore, parseState };
