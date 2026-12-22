#!/bin/bash
# Removes the NAT rules and chains that the bridge CNI plugin leaked in the
# minikube node.
#
# Each pod gets a `-A POSTROUTING -s <pod ip> -j CNI-<hash>` rule and a
# CNI-<hash> chain in the nat table; they are deleted when the pod's sandbox
# is torn down. The node's iptables (1.8.4, nf_tables backend) fails when
# several pods start in the same second (`iptables -t nat -S --wait: exit
# status -1`: --wait only serialises the legacy backend), the teardown then
# fails too, and the rule and chain stay forever. The bigger the table, the
# slower each call and the more calls overlap: on 2026-12-22 the node had 400
# such rules for 16 live pods and 1153 CNI chains, every CronJob burst lost a
# pod sandbox, and one health-sentinel run got a pod without working network
# (HTTP probes 000).
#
# The script keeps the rules whose source IP belongs to a pod (any phase),
# the chains still reachable from a non-CNI chain, and the plugin's static
# CNI-HOSTPORT-* chains (the ingress controller's hostPorts); every non-CNI
# line is kept as is. It saves the nat table in the node first
# (/home/docker/nat-backup-<time>.rules) and loads the result in one
# iptables-restore transaction. Pods being created or deleted would race with
# it, so it does nothing while one is.
#
# Run it on the minikube host, as the user that runs minikube:
#   deployment/cni-nat-prune.sh            # dry run: counts only
#   deployment/cni-nat-prune.sh --apply
# From cron (e.g. daily at 03:33, a minute no CronJob uses):
#   33 3 * * * /path/to/rmn/deployment/cni-nat-prune.sh --apply >>/tmp/cni-nat-prune.log 2>&1
# To undo:
#   minikube ssh -- "sudo iptables-restore -T nat < /home/docker/nat-backup-<time>.rules"
#
# Requires: bash, kubectl and minikube on the host.

set -euo pipefail

apply=no
case "${1:-}" in
  --apply) apply=yes ;;
  "") ;;
  *)
    echo "usage: $0 [--apply]" >&2
    exit 2
    ;;
esac

export PATH="$PATH:/usr/local/bin"
echo "== $(date -u +%FT%TZ) cni-nat-prune (apply=$apply)"

if kubectl get pods -A --no-headers |
  grep -E 'ContainerCreating|Pending|Init:|PodInitializing|Terminating'; then
  echo "pods are starting or stopping: nothing done, try again later"
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

kubectl get pods -A -o jsonpath='{range .items[*]}{.status.podIP}{"\n"}{end}' |
  grep -E '^[0-9.]+$' | sort -u >"$work/live_ips"
if [ ! -s "$work/live_ips" ]; then
  echo "no pod IP found: refusing to prune everything"
  exit 1
fi

# The part that runs inside the node.
cat >"$work/prune-node.sh" <<'NODE'
set -euo pipefail
live="$1"
mode="$2"
ts="$(date +%Y%m%d%H%M%S)"
backup="/home/docker/nat-backup-$ts.rules"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
sudo iptables-save -t nat >"$backup"

# 1. POSTROUTING -> CNI-* rules whose source IP has no pod.
awk -v live="$live" '
  BEGIN { while ((getline l < live) > 0) ok[l] = 1 }
  /^-A POSTROUTING .* -j CNI-/ {
    if (match($0, /-s [0-9.]+/)) {
      ip = substr($0, RSTART + 3, RLENGTH - 3)
      if (!(ip in ok)) next
    }
  }
  { print }' "$backup" >"$tmp/step1"

# 2. CNI-* chains no longer reachable from a non-CNI chain (fixed point).
awk '
  /^:/ { decl[++nd] = $0; next }
  /^-A / { rule[++nr] = $0; next }
  { other[++no] = $0 }
  END {
    for (i = 1; i <= nr; i++) {
      split(rule[i], f, " ")
      src[i] = f[2]
      dst[i] = ""
      if (match(rule[i], /-j CNI-[A-Za-z0-9-]+/))
        dst[i] = substr(rule[i], RSTART + 3, RLENGTH - 3)
    }
    for (i = 1; i <= nd; i++) {
      c = substr(decl[i], 2); sub(/ .*/, "", c)
      if (c !~ /^CNI-/ || c ~ /^CNI-HOSTPORT-/) keep[c] = 1
    }
    do {
      changed = 0
      for (i = 1; i <= nr; i++)
        if ((src[i] in keep) && dst[i] != "" && !(dst[i] in keep)) {
          keep[dst[i]] = 1
          changed = 1
        }
    } while (changed)
    for (i = 1; i <= no && other[i - 1] != "*nat"; i++) { print other[i]; h = i }
    for (i = 1; i <= nd; i++) {
      c = substr(decl[i], 2); sub(/ .*/, "", c)
      if (c in keep) print decl[i]
    }
    for (i = 1; i <= nr; i++) if (src[i] in keep) print rule[i]
    for (i = h + 1; i <= no; i++) print other[i]
  }' "$tmp/step1" >"$tmp/pruned"

echo "backup: $backup"
echo "nat lines: $(wc -l <"$backup") -> $(wc -l <"$tmp/pruned")"
echo "CNI chains: $(grep -c '^:CNI-' "$backup") -> $(grep -c '^:CNI-' "$tmp/pruned")"
echo "POSTROUTING CNI rules: $(grep -c '^-A POSTROUTING .*-j CNI-' "$backup")" \
  "-> $(grep -c '^-A POSTROUTING .*-j CNI-' "$tmp/pruned")"
if ! diff <(grep -v 'CNI-' "$backup") <(grep -v 'CNI-' "$tmp/pruned") >/dev/null; then
  echo "non-CNI rules would change: aborting"
  exit 1
fi
sudo iptables-restore --test <"$tmp/pruned"
if [ "$mode" = yes ]; then
  sudo iptables-restore -T nat <"$tmp/pruned"
  echo "applied"
fi
# Keep the last 5 backups.
ls -1t /home/docker/nat-backup-*.rules | tail -n +6 | xargs -r rm -f
NODE

minikube cp "$work/prune-node.sh" /home/docker/cni-nat-prune-node.sh >/dev/null
minikube cp "$work/live_ips" /home/docker/cni-nat-live-ips >/dev/null
minikube ssh -- bash /home/docker/cni-nat-prune-node.sh \
  /home/docker/cni-nat-live-ips "$apply" | tr -d '\r'
