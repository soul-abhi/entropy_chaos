# Shared helpers. Source after setting REPO_ROOT.

K8S_DIR="$REPO_ROOT/k8s"
MANIFESTS=(deployments.yaml services.yaml prometheus.yaml grafana.yaml loadgen.yaml network-policies.yaml)
DEPLOYMENTS=(service-a service-b risk-engine prometheus grafana loadgen)
APPS=(service-a service-b risk-engine loadgen)
GRAFANA_PASSWORD_CMD="kubectl get secret grafana-credentials -o jsonpath='{.data.admin-password}' | base64 -d"

banner() {
    printf '\n\033[1m========================================================\033[0m\n'
    printf '\033[1m  %s\033[0m\n' "$1"
    printf '\033[1m========================================================\033[0m\n'
}
note() { printf '  %s\n' "$*"; }
good() { printf '  \033[32m%s\033[0m\n' "$*"; }
warn() { printf '  \033[33m%s\033[0m\n' "$*"; }

# Manifests use imagePullPolicy: Never, so build inside minikube's daemon.
build_images() {
    local env app
    env="$(minikube -p minikube docker-env --shell bash)" || return 1
    eval "$env"
    for app in "${APPS[@]}"; do
        note "building     adaptive-chaos-$app:local"
        docker build -q "$@" -t "adaptive-chaos-$app:local" "$REPO_ROOT/$app" >/dev/null || return 1
    done
}

# Generated on first deploy so that no password is kept in the repository.
ensure_grafana_secret() {
    kubectl get secret grafana-credentials >/dev/null 2>&1 && return 0
    head -c 24 /dev/urandom | base64 | tr -d '/+=\n' |
        kubectl create secret generic grafana-credentials \
            --from-literal=admin-user=admin --from-file=admin-password=/dev/stdin >/dev/null
}

deploy_manifests() {
    local args=() manifest
    for manifest in "${MANIFESTS[@]}"; do args+=(-f "$K8S_DIR/$manifest"); done
    ensure_grafana_secret && kubectl apply "${args[@]}" >/dev/null
}

set_execution_mode() {
    kubectl set env deployment/risk-engine EXECUTION_MODE="$1" >/dev/null &&
        kubectl rollout status deployment/risk-engine --timeout=120s >/dev/null
}

# Clears cooldown, budget and recovery history between independent runs. The
# engine is stopped first so it cannot write the old state back.
restart_engine_clean() {
    kubectl scale deployment/risk-engine --replicas=0 >/dev/null &&
        { kubectl wait --for=delete pod -l app=risk-engine --timeout=60s >/dev/null 2>&1 || true; } &&
        kubectl patch configmap risk-engine-state --type=merge -p '{"data":null}' >/dev/null &&
        kubectl scale deployment/risk-engine --replicas=1 >/dev/null &&
        kubectl rollout status deployment/risk-engine --timeout=120s >/dev/null
}
