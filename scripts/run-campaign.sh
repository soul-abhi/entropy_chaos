#!/usr/bin/env bash
# Evaluation campaign with four arms: baseline, degraded, obs-loss, ungated.
# Each run restarts the risk engine and resets client counters so repeats are
# independent. Output goes to results/.
#
# Run from the repository root with the stack and load generator up.
# Usage: bash scripts/run-campaign.sh [arm ...]     (default: all four)

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
source "$REPO_ROOT/scripts/lib.sh"

RESULTS_DIR="${RESULTS_DIR:-results}"
CYCLES="${CYCLES:-8}"
RUNS="${RUNS:-3}"
CHECK_INTERVAL_S=30
# N cycles span N-1 intervals; the extra covers startup and log flush.
RUN_SECONDS=$(( CHECK_INTERVAL_S * (CYCLES - 1) + 20 ))
UNGATED_DELETE_INTERVAL_S=90
DEGRADED_FAILURE_RATE=0.5
BASELINE_FAILURE_RATE=0.05

mkdir -p "$RESULTS_DIR"

log() { printf '[campaign] %s\n' "$*"; }
err() { printf '[campaign] ERROR: %s\n' "$*" >&2; }

INJECTOR_PID=""

stop_injector() {
    [ -n "$INJECTOR_PID" ] || return 0
    kill "$INJECTOR_PID" 2>/dev/null || true
    wait "$INJECTOR_PID" 2>/dev/null || true
    INJECTOR_PID=""
}

cleanup() {
    stop_injector
    kubectl scale deployment/prometheus --replicas=1 >/dev/null 2>&1 || true
    kubectl scale deployment/risk-engine --replicas=1 >/dev/null 2>&1 || true
    kubectl set env deployment/service-a FAILURE_RATE="$BASELINE_FAILURE_RATE" >/dev/null 2>&1 || true
    set_execution_mode dry-run || err "could not restore dry-run mode; check EXECUTION_MODE"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

k8s() {
    if ! kubectl "$@"; then
        err "kubectl $* failed"
        return 1
    fi
}

reset_client_counters() {
    log "resetting loadgen counters"
    k8s exec deploy/loadgen -- wget -qO- --post-data='' http://localhost:3005/reset
}

capture_run() {
    local arm="$1" run="$2"
    log "capturing $arm run $run"
    k8s logs deployment/risk-engine > "$RESULTS_DIR/$arm-run$run-engine.log" 2>&1
    k8s exec deploy/loadgen -- wget -qO- http://localhost:3005/stats \
        > "$RESULTS_DIR/$arm-run$run-client.json"
    k8s get pods -l app=service-a -o json \
        > "$RESULTS_DIR/$arm-run$run-layout.json"
}

run_once() {
    local arm="$1" run="$2"
    log "=== $arm run $run/$RUNS (${RUN_SECONDS}s) ==="
    reset_client_counters
    log "restarting risk-engine with clean state"
    restart_engine_clean
    sleep "$RUN_SECONDS"
    capture_run "$arm" "$run"
}

set_failure_rate() {
    log "setting FAILURE_RATE=$1"
    k8s set env deployment/service-a FAILURE_RATE="$1"
    k8s rollout status deployment/service-a --timeout=180s
}

wait_for_error_convergence() {
    # The 1m rate windows need about two minutes to reflect a new failure rate.
    log "waiting 130s for the 1m rate windows to converge on the new failure rate"
    sleep 130
}

arm_baseline() {
    set_failure_rate "$BASELINE_FAILURE_RATE"
    sleep 20
    for run in $(seq 1 "$RUNS"); do run_once baseline "$run"; done
}

arm_degraded() {
    set_failure_rate "$DEGRADED_FAILURE_RATE"
    wait_for_error_convergence
    for run in $(seq 1 "$RUNS"); do run_once degraded "$run"; done
}

arm_obs_loss() {
    # Healthy but unobservable, so blocking is attributable to missing metrics only.
    set_failure_rate "$BASELINE_FAILURE_RATE"
    log "scaling Prometheus to zero replicas"
    k8s scale deployment/prometheus --replicas=0
    sleep 15
    for run in $(seq 1 "$RUNS"); do run_once obs-loss "$run"; done
    log "restoring Prometheus"
    k8s scale deployment/prometheus --replicas=1
    k8s rollout status deployment/prometheus --timeout=180s
}

arm_ungated() {
    set_failure_rate "$DEGRADED_FAILURE_RATE"
    wait_for_error_convergence
    log "scaling the risk engine to zero; chaos is now schedule-driven"
    k8s scale deployment/risk-engine --replicas=0
    sleep 10

    for run in $(seq 1 "$RUNS"); do
        log "=== ungated run $run/$RUNS (${RUN_SECONDS}s) ==="
        reset_client_counters

        (
            end=$(( $(date +%s) + RUN_SECONDS ))
            while [ "$(date +%s)" -lt "$end" ]; do
                pod=$(kubectl get pods -l app=service-a -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
                if [ -n "$pod" ] && k8s delete pod "$pod" --wait=false >/dev/null; then
                    log "ungated injection: deleted $pod"
                fi
                sleep "$UNGATED_DELETE_INTERVAL_S"
            done
        ) > "$RESULTS_DIR/ungated-run$run-injections.log" 2>&1 &
        INJECTOR_PID=$!

        sleep "$RUN_SECONDS"

        # Kill rather than wait: waiting on its sleep would lengthen this window and
        # make request counts incomparable with the gated arms.
        stop_injector

        k8s exec deploy/loadgen -- wget -qO- http://localhost:3005/stats \
            > "$RESULTS_DIR/ungated-run$run-client.json"
        k8s get pods -l app=service-a -o json \
            > "$RESULTS_DIR/ungated-run$run-layout.json"
        log "captured ungated run $run"
    done

    log "restoring the risk engine"
    k8s scale deployment/risk-engine --replicas=1
    k8s rollout status deployment/risk-engine --timeout=180s
}

ARMS=("$@")
if [ ${#ARMS[@]} -eq 0 ]; then
    ARMS=(baseline degraded obs-loss ungated)
fi

log "switching the gate to live mode; it is restored to dry-run on exit"
set_execution_mode live

for arm in "${ARMS[@]}"; do
    case "$arm" in
        baseline) arm_baseline ;;
        degraded) arm_degraded ;;
        obs-loss) arm_obs_loss ;;
        ungated)  arm_ungated ;;
        *) err "unknown arm: $arm"; exit 1 ;;
    esac
done

log "campaign complete; results in $RESULTS_DIR/"