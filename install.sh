#!/usr/bin/env bash
# First deploy on srv: update.sh, then registration of the public domain unless another instance holds it
# (manage_repos then passes it in INSTANCE_FOREIGN_DOMAINS and the instance runs on loopback only).
set -euo pipefail
cd "$(dirname "$0")"

./update.sh

domain="${INSTANCE_DOMAIN:-}"
case " ${INSTANCE_FOREIGN_DOMAINS:-} " in
  *" $domain "*) domain="" ;;
esac
# opencalory.pilarj.cz is a testing domain (decisions of Jakub, 2026-12-03 and 2026-12-06), so it is registered like any other.
# This script never deletes or recreates data: update.sh only runs `build` and `up -d`; existing volumes are kept.
# Never take over a hostname that already points at another service (the legacy opencalory-deploy instance):
# add-nginx-host overwrites the current target, which would switch traffic before the guarded migration
# (server-tools PR #315, tunnel/switch_testing_domain.sh) has made its backup and checks, or undo its rollback.
# Only a free hostname or one already pointing at this instance is registered; the transfer itself belongs to the migration.
# Fails closed: if the current ingress cannot be read, nothing is changed.
if [ -n "$domain" ]; then
  ingress_ctl="${INGRESS_CTL:-}"
  if [ -z "$ingress_ctl" ] && add_host_bin="$(command -v add-nginx-host)"; then
    ingress_ctl="$(dirname "$(dirname "$(readlink -f "$add_host_bin")")")/tunnel/ingress.sh"
  fi
  if ! ingress_list="$("$ingress_ctl" list)"; then
    echo "not registering $domain: cannot read the current ingress, nothing changed" >&2
    domain=""
  else
    current_target="$(printf '%s\n' "$ingress_list" | awk -v h="$domain" '$1 == h {print $2}')"
    if [ -n "$current_target" ] && [ "$current_target" != "http://127.0.0.1:${INSTANCE_PORT:-}" ]; then
      echo "not registering $domain: it already points at $current_target; the switch belongs to the guarded migration" >&2
      domain=""
    fi
  fi
fi
if [ -n "$domain" ]; then
  add-nginx-host -h "$domain" -c "$INSTANCE_CONTAINER" -p 3000
fi
