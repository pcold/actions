#!/usr/bin/env bash
# Starts every stopped spot runner so GitHub does not delete a registration that sat idle.
set -euo pipefail

# shellcheck source=pick-runner.sh
source "$(dirname "$0")/pick-runner.sh"

repo_visibility=$(visibility) || repo_visibility=''
if [[ -z $repo_visibility ]]; then
  echo "::error::The repository visibility could not be read."
  exit 1
fi
if [[ $repo_visibility != private && $repo_visibility != internal ]]; then
  echo "Skipping keepalive: a public repository never uses a self-hosted runner."
  exit 0
fi

if [[ -z ${CLOUD_CREDENTIALS:-} || -z ${CLOUD_PROJECT:-} || -z ${CLOUD_ZONE:-} || -z ${RUNNER_INSTANCES:-} ]]; then
  echo "::error::Keepalive needs cloud credentials, project, zone, and instances."
  exit 1
fi

key=$(mktemp)
printf '%s\n' "$CLOUD_CREDENTIALS" > "$key"
gcloud auth activate-service-account --key-file="$key" >/dev/null
rm -f "$key"

failed=0
up=''
pending=$RUNNER_INSTANCES
last_retry=$((SECONDS + ${SPOT_WAIT_SECONDS:-300}))
while true; do
  stocked_out=''
  while read -r instance; do
    [[ -z $instance ]] && continue
    result=0
    start_spot "$instance" || result=$?
    case $result in
      0) up+="${instance}"$'\n' ;;
      2) stocked_out+="${instance}"$'\n' ;;
      *)
        echo "::error::${start_failure}"
        failed=1
        ;;
    esac
  done <<< "$pending"
  pending=$stocked_out
  if [[ -z $pending ]] || ((SECONDS + ${SPOT_SLEEP:-20} >= last_retry)); then
    break
  fi
  sleep "${SPOT_SLEEP:-20}"
  not_seen=''
  while read -r instance; do
    if [[ -n $instance ]] && ! online_named "$instance"; then
      not_seen+="${instance}"$'\n'
    fi
  done <<< "$up"
  up=$not_seen
done

while read -r instance; do
  [[ -z $instance ]] && continue
  echo "::error::${instance} did not start: no spot capacity in ${CLOUD_ZONE}."
  failed=1
done <<< "$pending"

if ! wait_named "$up"; then
  echo "::error::A listed runner did not come online. GitHub may have deleted its registration."
  failed=1
fi

exit "$failed"
