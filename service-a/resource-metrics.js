// Measures CPU and memory against the container cgroup limits, not the node's
// totals, which would make a healthy container read as near zero.
// Duplicated in service-a and service-b (separate Docker contexts): keep in step.

const fs = require('fs');
const os = require('os');

const CGROUP_V2_CPU_MAX = '/sys/fs/cgroup/cpu.max';
const CGROUP_V1_CPU_QUOTA = '/sys/fs/cgroup/cpu/cpu.cfs_quota_us';
const CGROUP_V1_CPU_PERIOD = '/sys/fs/cgroup/cpu/cpu.cfs_period_us';

const CGROUP_V2_MEMORY_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_V1_MEMORY_LIMIT = '/sys/fs/cgroup/memory/memory.limit_in_bytes';

// cgroup v1 reports "no limit" as a value near 2^63. Use 2 ** 50, not 1 << 50:
// JS shifts wrap at 32 bits, which would reject every real limit.
const UNLIMITED_FLOOR = 2 ** 50;

let cachedCpuQuota = null;
let cachedMemoryLimit;

function readCpuQuota() {
    if (cachedCpuQuota !== null) return cachedCpuQuota;

    // cgroup v2: cpu.max holds "quota period", where quota may be "max".
    try {
        const content = fs.readFileSync(CGROUP_V2_CPU_MAX, 'utf-8').trim();
        const parts = content.split(/\s+/);
        if (parts.length === 2) {
            const quota = parts[0];
            const period = parseInt(parts[1], 10);
            if (quota !== 'max' && !isNaN(period) && period > 0) {
                const quotaNum = parseInt(quota, 10);
                if (!isNaN(quotaNum) && quotaNum > 0) {
                    cachedCpuQuota = quotaNum / period;
                    return cachedCpuQuota;
                }
            }
        }
    } catch {
        // Not cgroup v2; try v1.
    }

    try {
        const quotaContent = fs.readFileSync(CGROUP_V1_CPU_QUOTA, 'utf-8').trim();
        const periodContent = fs.readFileSync(CGROUP_V1_CPU_PERIOD, 'utf-8').trim();
        const quota = parseInt(quotaContent, 10);
        const period = parseInt(periodContent, 10);
        if (quota > 0 && period > 0) {
            cachedCpuQuota = quota / period;
            return cachedCpuQuota;
        }
    } catch {
        // Not cgroup v1; use the host CPU count.
    }

    cachedCpuQuota = os.cpus().length;
    return cachedCpuQuota;
}

function memoryLimitBytes() {
    if (cachedMemoryLimit !== undefined) return cachedMemoryLimit;

    for (const path of [CGROUP_V2_MEMORY_MAX, CGROUP_V1_MEMORY_LIMIT]) {
        try {
            const raw = fs.readFileSync(path, 'utf-8').trim();
            if (raw === 'max') {
                continue;
            }
            const value = Number(raw);
            if (Number.isFinite(value) && value > 0 && value < UNLIMITED_FLOOR) {
                cachedMemoryLimit = value;
                return value;
            }
        } catch {
            // Path absent on this cgroup version; try the next.
        }
    }
    cachedMemoryLimit = null;
    return null;
}

function createCpuSampler() {
    let lastUsage = process.cpuUsage();
    let lastAt = Date.now();

    return function sampleCpuPercent() {
        const now = Date.now();
        const elapsedMs = Math.max(now - lastAt, 1);
        const delta = process.cpuUsage(lastUsage);
        const usedMicros = delta.user + delta.system;

        lastUsage = process.cpuUsage();
        lastAt = now;

        const cpuQuota = readCpuQuota();
        const maxMicros = elapsedMs * 1000 * cpuQuota;

        if (maxMicros <= 0) return 0;
        return Math.min(100, (usedMicros / maxMicros) * 100);
    };
}

function sampleMemoryPercent() {
    const rss = process.memoryUsage().rss;
    const limit = memoryLimitBytes();

    if (limit === null || limit <= 0) {
        return NaN;
    }

    return Math.min(100, (rss / limit) * 100);
}

module.exports = { createCpuSampler, sampleMemoryPercent, memoryLimitBytes, readCpuQuota };