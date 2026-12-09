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
if [ -n "$domain" ]; then
  add-nginx-host -h "$domain" -c "$INSTANCE_CONTAINER" -p 3000
fi
