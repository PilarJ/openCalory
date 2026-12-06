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
# Browser data (IndexedDB, service worker) follows the origin: never put testing on the production origin.
# A handover needs a dedicated testing hostname, set as `domain:` of the testing instance in .deploys.yml.
if [ "$domain" = "opencalory.pilarj.cz" ]; then
  echo "not registering opencalory.pilarj.cz for testing: it is the production origin, use a dedicated testing hostname" >&2
  domain=""
fi
if [ -n "$domain" ]; then
  add-nginx-host -h "$domain" -c "$INSTANCE_CONTAINER" -p 3000
fi
