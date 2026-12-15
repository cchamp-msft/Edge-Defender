#!/usr/bin/env bash
# Apply k8s/ (goflow2 flow collector and the UDM network Grafana dashboard) to the cluster.
#
#   scripts/k8s-deploy.sh           # apply
#   scripts/k8s-deploy.sh --diff    # show what would change
#
# Needs EDGE_KUBECONFIG and EDGE_TARGET_SERVER (env or .env). The shell's ambient KUBECONFIG
# may point at another cluster; this script ignores it and refuses to run unless the API
# server is EDGE_TARGET_SERVER. If .local/k8s/kustomization.yaml exists (an overlay with this
# cluster's label keys and node name), that is applied instead of the bare k8s/.
set -euo pipefail
cd "$(dirname "$0")/.."

[[ -f .env ]] && { set -a; . ./.env; set +a; }
TARGET_SERVER="${EDGE_TARGET_SERVER:?set EDGE_TARGET_SERVER (env or .env), e.g. https://<api-server>:6443}"
export KUBECONFIG="${EDGE_KUBECONFIG:?set EDGE_KUBECONFIG (env or .env) to the cluster kubeconfig}"
K=k8s/; [[ -f .local/k8s/kustomization.yaml ]] && K=.local/k8s/
server=$(kubectl config view --minify -o jsonpath='{.clusters[0].cluster.server}')
if [[ "$server" != "$TARGET_SERVER" ]]; then
  echo "refusing: $KUBECONFIG points at $server, expected $TARGET_SERVER" >&2
  exit 1
fi
MSYS_NO_PATHCONV=1 kubectl get --raw /readyz >/dev/null   # (Git Bash would rewrite the path)

case "${1:-}" in
  --diff) kubectl diff -k "$K" || true; exit 0 ;;
  "") ;;
  *) echo "unknown arg: $1" >&2; exit 2 ;;
esac

kubectl apply -k "$K"
kubectl -n edge-defender rollout status deployment/goflow2 --timeout=3m
