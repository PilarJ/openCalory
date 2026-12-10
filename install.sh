#!/usr/bin/env bash
# First deploy on srv: update.sh only. The public hostname is registered by the guarded switch, not here.
set -euo pipefail
cd "$(dirname "$0")"

./update.sh

# This script never registers a hostname in the ingress and never deletes or recreates data:
# update.sh only runs `build` and `up -d`; existing volumes are kept.
# The first registration of the testing hostname (opencalory.pilarj.cz) belongs to the guarded switch
# (server-tools PR #315, tunnel/switch_testing_domain.sh), which makes its backup and checks first and
# takes the per-repository deploy lock. An unconditional `add-nginx-host` here would overwrite a target
# that another ingress writer assigned between a read and the write, and add-nginx-host cannot be made
# conditional on the previous target. The instance runs on loopback (127.0.0.1:$INSTANCE_PORT) until then.
