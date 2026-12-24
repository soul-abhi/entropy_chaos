#!/usr/bin/env bash
# Narrated live demonstration; run-campaign.sh is the measuring harness.
# Restores the baseline on exit.
#
# Usage: bash scripts/demo.sh
# Optional: DEMO_PHASE{1,2,3}_SECONDS, DEMO_KEEP_RUNNING=true

set -uo pipefail

PHASE1_SECONDS="${DEMO_PHASE1_SECONDS:-90}"
PHASE2_SECONDS="${DEMO_PHASE2_SECONDS:-180}"
PHASE3_SECONDS="${DEMO_PHASE3_SECONDS:-90}"
KEEP_RUNNING="${DEMO_KEEP_RUNNING:-false}"
BASELINE_FAILURE_RATE=0.05
DEGRADED_FAILURE_RATE=0.5

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/lib.sh"

show_decision() {
    local json
    json=$(kubectl exec deploy/risk-engine -- wget -qO- http://localhost:3002/decision 2>/dev/null)
    if [ -z "$json" ]; then
        note "(could not reach /decision)"
        return
    fi
    printf '%s' "$json" | python3 -c "
import json,sys
try:
    d = json.load(sys.stdin)
except Exception:
    print('  (no decision yet)'); raise SystemExit
print(f\"  RRS          : {d.get('rrs')}\")
print(f\"  state        : {d.get('systemState')}\")
print(f\"  decision     : {d.get('decision')}\")
print(f\"  action       : {d.get('chaosAction')}\")
print(f\"  raw metrics  : {json.dumps(d.get('rawMetrics'))}\")
"
}

restore() {
    banner "Restoring baseline state"
    set_execution_mode dry-run || warn "could not restore dry-run mode"
    kubectl scale deployment/prometheus --replicas=1 >/dev/null 2>&1
    kubectl scale deployment/risk-engine --replicas=1 >/dev/null 2>&1
    kubectl set env deployment/service-a FAILURE_RATE="$BASELINE_FAILURE_RATE" >/dev/null 2>&1
    kubectl rollout status deployment/prometheus --timeout=120s >/dev/null 2>&1
    kubectl rollout status deployment/risk-engine --timeout=120s >/dev/null 2>&1
    kubectl rollout status deployment/service-a --timeout=180s >/dev/null 2>&1

    if [ "$KEEP_RUNNING" != "true" ]; then
        kubectl scale deployment/loadgen --replicas=0 >/dev/null 2>&1
        note "load generator stopped (set DEMO_KEEP_RUNNING=true to leave it up)"
    fi
    note "done"
}

trap restore EXIT

banner "Adaptive Risk-Aware Chaos: live demonstration"
kubectl get deploy >/dev/null 2>&1 || { echo "cluster unreachable"; exit 1; }

note "Switching the gate to live mode: it will evict Service A pods until this demo ends."
# Mode first: a dry-run cycle after the reset would start a cooldown.
set_execution_mode live || { echo "could not enable live mode"; exit 1; }
restart_engine_clean || { echo "could not reset the gate"; exit 1; }

note "Starting the in-cluster load generator (4 workers, ~5.6 req/s against Service A)."
kubectl scale deployment/loadgen --replicas=1 >/dev/null 2>&1
kubectl rollout status deployment/loadgen --timeout=120s >/dev/null 2>&1
note "Grafana dashboard:  kubectl port-forward svc/grafana 3003:3000  ->  http://localhost:3003"
note "                   user admin, password: $GRAFANA_PASSWORD_CMD"

banner "Phase 1  -  Healthy system: the gate ADMITS chaos"
note "FAILURE_RATE=0.05, everything observable."
note "Watch for: state SAFE, RRS well below 40, a pod evicted, Kubernetes replacing it"
note "           within a few seconds, and the cooldown holding back the next eviction."
note "Waiting up to ${PHASE1_SECONDS}s for a couple of control cycles..."
sleep "$PHASE1_SECONDS"
show_decision

banner "Phase 2  -  Degraded system: the gate BLOCKS chaos"
note "Raising FAILURE_RATE to 0.5. The 1-minute rate window needs ~2 minutes to"
note "converge, which is why this phase is longer."
note "Watch for: the same pods surviving, RRS crossing 40 into MODERATE, and every"
note "           cycle recording BLOCK_CHAOS. This is the core claim: a schedule-based"
note "           tool would inject here anyway."
kubectl set env deployment/service-a FAILURE_RATE="$DEGRADED_FAILURE_RATE" >/dev/null 2>&1
kubectl rollout status deployment/service-a --timeout=180s >/dev/null 2>&1
sleep "$PHASE2_SECONDS"
show_decision

banner "Phase 3  -  Observability loss: the gate FAILS CLOSED"
note "Scaling Prometheus to zero. The services stay healthy and keep serving traffic."
note "Watch for: state UNKNOWN and action BLOCKED_OBSERVABILITY_LOSS, with no chaos"
note "           even though the system would have looked fine. The gate refuses to"
note "           assume health it cannot observe."
kubectl scale deployment/prometheus --replicas=0 >/dev/null 2>&1
sleep "$PHASE3_SECONDS"
show_decision

banner "Demonstration complete"
note "Restoring the cluster. Nothing was left in a degraded state."
