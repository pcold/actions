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
while read -r instance; do
  [[ -z $instance ]] && continue
  if ! json=$(gcloud compute instances describe "$instance" --project "$CLOUD_PROJECT" --zone "$CLOUD_ZONE" --format=json); then
    echo "::error::Could not describe ${instance}."
    failed=1
    continue
  fi
  model=$(jq -r '.scheduling.provisioningModel // empty' <<< "$json")
  preemptible=$(jq -r '.scheduling.preemptible // false' <<< "$json")
  if [[ $model != SPOT && $preemptible != true ]]; then
    echo "::error::${instance} is not a spot instance."
    failed=1
    continue
  fi
  status=$(jq -r '.status // empty' <<< "$json")
  if [[ $status == RUNNING ]]; then
    echo "${instance} is already running."
    continue
  fi
  if ! start_spot "$instance"; then
    failed=1
  fi
done <<< "$RUNNER_INSTANCES"

if ! wait_named; then
  echo "::error::A listed runner did not come online. GitHub may have deleted its registration."
  failed=1
fi

exit "$failed"
