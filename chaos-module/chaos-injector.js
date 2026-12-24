const { execFileSync } = require('child_process');

const targetLabel = process.argv[2] || 'app=service-a';
const KUBECTL_TIMEOUT_MS = Number(process.env.KUBECTL_TIMEOUT_MS || 10000);

// Argument array, never a shell string: the selector comes from the command line.
function kubectl(args) {
    return execFileSync('kubectl', args, {
        encoding: 'utf-8',
        timeout: KUBECTL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
    });
}

function deleteOnePod(labelSelector) {
    const podName = kubectl([
        'get', 'pods', '-l', labelSelector, '-o', 'jsonpath={.items[0].metadata.name}',
    ]).trim();

    if (!podName) {
        throw new Error(`No pod found for selector: ${labelSelector}`);
    }

    kubectl(['delete', 'pod', podName, '--wait=false']);
    return podName;
}

try {
    const deletedPod = deleteOnePod(targetLabel);
    console.log(`[chaos-module] Deleted pod: ${deletedPod}`);
} catch (error) {
    console.error(`[chaos-module] Failed to delete pod: ${error.message}`);
    process.exit(1);
}
