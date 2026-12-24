#!/usr/bin/env bash

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
K8S_DIR="$REPO_ROOT/k8s"

MANIFESTS=(prometheus.yaml grafana.yaml services.yaml deployments.yaml loadgen.yaml network-policies.yaml)
DEPLOYMENTS=(service-a service-b risk-engine prometheus grafana loadgen)
SERVICES=(service-a service-b risk-engine prometheus grafana loadgen)
IMAGES=(
    adaptive-chaos-service-a:local
    adaptive-chaos-service-b:local
    adaptive-chaos-risk-engine:local
    adaptive-chaos-loadgen:local
)
# Created by earlier versions; no longer in k8s/.
ORPHAN_CONFIGMAPS=(loadgen-script risk-engine-cooldown risk-engine-experiments)
LOCAL_NODE_PATTERN='node .*(service-a|service-b|risk-engine|loadgen|chaos-module)/'

DO_STOP=false DO_DELETE=false DO_PF=false DO_IMAGES=false DO_MINIKUBE=false DO_LOCAL=false
ASSUME_YES=false

usage() {
    cat <<'USAGE'
Stop everything this project starts, in escalating tiers. Objects are addressed
by name, not label selector, so unrelated workloads are never matched.

Usage:
  bash scripts/kill.sh                  # dry run: print the plan, change nothing
  bash scripts/kill.sh --stop           # scale the project's Deployments to 0
  bash scripts/kill.sh --port-forwards  # kill this project's port-forwards
  bash scripts/kill.sh --delete         # delete the project's cluster objects
  bash scripts/kill.sh --images         # remove the four built images
  bash scripts/kill.sh --minikube       # stop the minikube cluster
  bash scripts/kill.sh --all            # all of the above
  bash scripts/kill.sh --local          # also kill local node dev processes

  -y, --yes    skip the confirmation prompt
USAGE
}

for arg in "$@"; do
    case "$arg" in
        --stop)          DO_STOP=true ;;
        --delete)        DO_DELETE=true ;;
        --port-forwards) DO_PF=true ;;
        --images)        DO_IMAGES=true ;;
        --minikube)      DO_MINIKUBE=true ;;
        --local)         DO_LOCAL=true ;;
        --all)           DO_STOP=true DO_DELETE=true DO_PF=true DO_IMAGES=true DO_MINIKUBE=true ;;
        -y|--yes)        ASSUME_YES=true ;;
        -h|--help)       usage; exit 0 ;;
        *) printf 'unknown option: %s\n' "$arg" >&2; exit 2 ;;
    esac
done

banner() {
    printf '\n\033[1m========================================================\033[0m\n'
    printf '\033[1m  %s\033[0m\n' "$1"
    printf '\033[1m========================================================\033[0m\n'
}
note()  { printf '  %s\n' "$*"; }
warn()  { printf '  \033[33m%s\033[0m\n' "$*"; }
die()   { printf '\033[31merror:\033[0m %s\n' "$*" >&2; exit 1; }

cluster_reachable() { kubectl get nodes >/dev/null 2>&1; }

if ! $DO_STOP && ! $DO_DELETE && ! $DO_PF && ! $DO_IMAGES && ! $DO_MINIKUBE && ! $DO_LOCAL; then
    banner "kill.sh — dry run (nothing will change)"
    note "No action selected, so this is a plan only. Add a flag to act."
    note ""
    note "--stop            scale to 0: ${DEPLOYMENTS[*]}"
    note "--port-forwards   kill 'kubectl port-forward' for: ${SERVICES[*]}"
    note "--delete          delete the objects in k8s/: ${MANIFESTS[*]}"
    note "                  plus the orphaned ConfigMap(s): ${ORPHAN_CONFIGMAPS[*]}"
    note "--images          remove: ${IMAGES[*]}"
    note "--minikube        minikube stop"
    note "--local           kill local node processes matching: $LOCAL_NODE_PATTERN"
    note "--all             everything except --local"
    note ""
    note "Add -y to skip confirmation."
    note ""
    if cluster_reachable; then
        note "Currently running:"
        kubectl get deploy -o custom-columns='    NAME:.metadata.name,READY:.status.readyReplicas,DESIRED:.spec.replicas' 2>/dev/null
    else
        warn "cluster unreachable — cluster actions would be skipped"
    fi
    exit 0
fi

if ! $ASSUME_YES; then
    banner "This will change state"
    note ""
    $DO_STOP     && note "STOP      scale ${DEPLOYMENTS[*]} to 0 replicas"
    $DO_PF       && note "PORT-FWD  kill kubectl port-forward processes for this project"
    $DO_DELETE   && note "DELETE    remove every object defined in k8s/ plus ${ORPHAN_CONFIGMAPS[*]}"
    $DO_IMAGES   && note "IMAGES    remove ${IMAGES[*]} from the minikube daemon"
    $DO_MINIKUBE && note "MINIKUBE  minikube stop  (stops the whole cluster, not just this project)"
    $DO_LOCAL    && note "LOCAL     kill local node processes matching: $LOCAL_NODE_PATTERN"
    note ""
    $DO_DELETE && warn "DELETE is the only irreversible tier — re-apply k8s/ to restore."
    $DO_IMAGES && warn "IMAGES means the next run needs a full rebuild (four docker builds)."
    note ""
    printf '  Proceed? [y/N] '
    read -r reply </dev/tty || reply=n
    case "$reply" in
        y|Y|yes|YES) ;;
        *) note "aborted; nothing changed"; exit 0 ;;
    esac
fi

if $DO_STOP; then
    banner "Scaling the project's Deployments to 0"
    if ! cluster_reachable; then
        warn "cluster unreachable — skipped"
    else
        for d in "${DEPLOYMENTS[@]}"; do
            if kubectl get deploy "$d" >/dev/null 2>&1; then
                kubectl scale deployment/"$d" --replicas=0 >/dev/null 2>&1 \
                    && note "scaled down  $d" || warn "failed to scale  $d"
            else
                note "absent       $d"
            fi
        done
        note "restore with: kubectl scale deployment/<name> --replicas=<n>, or re-apply k8s/"
    fi
fi

if $DO_PF; then
    banner "Killing port-forward processes"
    killed=0
    for s in "${SERVICES[@]}"; do
        if pkill -f "port-forward.*svc/${s}([[:space:]]|$)" 2>/dev/null; then
            note "killed       port-forward svc/$s"
            killed=$((killed + 1))
        fi
    done
    [ "$killed" -eq 0 ] && note "none running"
fi

if $DO_DELETE; then
    banner "Deleting the project's objects"
    if ! cluster_reachable; then
        warn "cluster unreachable — skipped"
    else
        for m in "${MANIFESTS[@]}"; do
            if [ -f "$K8S_DIR/$m" ]; then
                kubectl delete -f "$K8S_DIR/$m" --ignore-not-found >/dev/null 2>&1 \
                    && note "deleted      $m" || warn "failed       $m"
            else
                warn "missing      $K8S_DIR/$m"
            fi
        done
        for c in "${ORPHAN_CONFIGMAPS[@]}"; do
            if kubectl get configmap "$c" >/dev/null 2>&1; then
                kubectl delete configmap "$c" --ignore-not-found >/dev/null 2>&1 \
                    && note "deleted      configmap/$c (orphan)" || warn "failed       configmap/$c"
            fi
        done
        kubectl delete secret grafana-credentials --ignore-not-found >/dev/null 2>&1 \
            && note "deleted      secret/grafana-credentials" || warn "failed       secret/grafana-credentials"
        note "restore with: bash scripts/showcase.sh"
    fi
fi

if $DO_IMAGES; then
    banner "Removing built images"
    if ! command -v docker >/dev/null 2>&1; then
        warn "docker not found — skipped"
    else
        # The images live in minikube's Docker daemon.
        eval "$(minikube -p minikube docker-env --shell bash 2>/dev/null)" || true
        for i in "${IMAGES[@]}"; do
            if docker image inspect "$i" >/dev/null 2>&1; then
                docker rmi "$i" >/dev/null 2>&1 && note "removed      $i" || warn "failed       $i"
            else
                note "absent       $i"
            fi
        done
    fi
fi

if $DO_LOCAL; then
    banner "Killing local node processes"
    matches=$(pgrep -af "$LOCAL_NODE_PATTERN" 2>/dev/null)
    if [ -z "$matches" ]; then
        note "none running"
    else
        printf '%s\n' "$matches" | while IFS= read -r line; do note "killing  $line"; done
        pkill -f "$LOCAL_NODE_PATTERN" 2>/dev/null && note "done" || warn "none killed"
    fi
fi

if $DO_MINIKUBE; then
    banner "Stopping minikube"
    if ! command -v minikube >/dev/null 2>&1; then
        warn "minikube not found — skipped"
    else
        warn "this stops the whole cluster, including anything else in it"
        minikube stop && note "stopped" || warn "minikube stop failed"
    fi
fi

banner "Done"
if $DO_DELETE; then
    note "objects removed — bring the stack back with: bash scripts/showcase.sh"
fi
