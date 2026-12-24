// Calls the Kubernetes API directly over HTTPS; no kubectl shell-out.

const fs = require('fs');
const https = require('https');

const SERVICE_ACCOUNT_PATH = '/var/run/secrets/kubernetes.io/serviceaccount';
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

function createK8sClient({
    namespace,
    timeoutMs = 10000,
    host = process.env.KUBERNETES_SERVICE_HOST || 'kubernetes.default.svc',
    port = process.env.KUBERNETES_SERVICE_PORT || '443',
    serviceAccountPath = SERVICE_ACCOUNT_PATH,
} = {}) {
    let agent = null;

    // Throws when the CA is missing: the bearer token is never sent unverified.
    function getAgent() {
        agent ??= new https.Agent({ ca: fs.readFileSync(`${serviceAccountPath}/ca.crt`), keepAlive: true });
        return agent;
    }

    async function request(method, path, body) {
        // Read on every call because the kubelet rotates the projected token.
        const token = (await fs.promises.readFile(`${serviceAccountPath}/token`, 'utf-8')).trim();
        const payload = body ? JSON.stringify(body) : null;
        const options = {
            method,
            host,
            port,
            path,
            agent: getAgent(),
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/json',
                ...(payload && {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(payload),
                }),
            },
        };

        return new Promise((resolve, reject) => {
            const req = https.request(options, (res) => {
                const chunks = [];
                let size = 0;
                res.on('data', (chunk) => {
                    size += chunk.length;
                    if (size > MAX_RESPONSE_BYTES) req.destroy(new Error('response too large'));
                    else chunks.push(chunk);
                });
                res.on('error', reject);
                res.on('end', () => {
                    const text = Buffer.concat(chunks).toString('utf-8');
                    if (res.statusCode < 200 || res.statusCode >= 300) {
                        const error = new Error(`Kubernetes API ${method} failed with ${res.statusCode}`);
                        error.statusCode = res.statusCode;
                        reject(error);
                        return;
                    }
                    try {
                        resolve(text ? JSON.parse(text) : {});
                    } catch (error) {
                        reject(error);
                    }
                });
            });
            req.on('error', reject);
            req.end(payload);
        });
    }

    const core = `/api/v1/namespaces/${encodeURIComponent(namespace)}`;
    const apps = `/apis/apps/v1/namespaces/${encodeURIComponent(namespace)}`;

    return {
        getDeployment: (name) => request('GET', `${apps}/deployments/${encodeURIComponent(name)}`),
        listPods: (selector) => request('GET', `${core}/pods?labelSelector=${encodeURIComponent(selector)}`),
        evictPod: (name) => request('POST', `${core}/pods/${encodeURIComponent(name)}/eviction`, {
            apiVersion: 'policy/v1',
            kind: 'Eviction',
            metadata: { name, namespace },
        }),
        getConfigMap: (name) => request('GET', `${core}/configmaps/${encodeURIComponent(name)}`),
        replaceConfigMap: (name, configMap) =>
            request('PUT', `${core}/configmaps/${encodeURIComponent(name)}`, configMap),
    };
}

module.exports = { createK8sClient };
