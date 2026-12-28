#!/usr/bin/env bash
# Chooses the Gradle job's runner. Hosted unless a private caller opted in and a matching runner is online.
set -euo pipefail

hosted_label=${HOSTED_LABEL:-ubuntu-latest}
self_hosted_label=${SELF_HOSTED_LABEL:-self-hosted}

choose() {
  echo "label=$1" >> "$GITHUB_OUTPUT"
  echo "reason=$2" >> "$GITHUB_OUTPUT"
  echo "$2"
}

hosted() {
  local reason=$1 warn=${2:-}
  choose "$hosted_label" "$reason"
  if [[ -n $warn ]]; then
    echo "::warning title=Hosted runner::${reason}"
    if [[ -n ${GITHUB_STEP_SUMMARY:-} ]]; then
      printf '%s\n' "$reason" >> "$GITHUB_STEP_SUMMARY"
    fi
  fi
}

visibility() {
  if [[ -n ${REPO_VISIBILITY:-} ]]; then
    printf '%s\n' "$REPO_VISIBILITY"
    return
  fi
  gh api "repos/${GITHUB_REPOSITORY}" --jq .visibility
}

online_runner() {
  local token=${RUNNER_STATUS_TOKEN:-}
  if [[ -z $token ]]; then
    return 1
  fi
  local runners
  runners=$(GH_TOKEN=$token gh api --paginate "repos/${GITHUB_REPOSITORY}/actions/runners")
  jq -e --arg label "$self_hosted_label" \
    '[.runners[]? | select(.status == "online") | .labels[]?.name] | index($label) != null' \
    <<< "$runners" >/dev/null
}

# Every start path goes through here. A VM that is not spot is never started, and nothing is created as STANDARD.
start_spot() {
  local instance=$1 json model preemptible
  json=$(gcloud compute instances describe "$instance" --project "$CLOUD_PROJECT" --zone "$CLOUD_ZONE" --format=json)
  model=$(jq -r '.scheduling.provisioningModel // empty' <<< "$json")
  preemptible=$(jq -r '.scheduling.preemptible // false' <<< "$json")
  if [[ $model != SPOT && $preemptible != true ]]; then
    echo "Refusing to start ${instance}: it is not a spot instance."
    return 1
  fi
  gcloud compute instances start "$instance" --project "$CLOUD_PROJECT" --zone "$CLOUD_ZONE"
}

wait_online() {
  local deadline=$((SECONDS + ${WAIT_SECONDS:-180}))
  while ((SECONDS < deadline)); do
    if online_runner; then
      return 0
    fi
    sleep "${WAIT_SLEEP:-5}"
  done
  online_runner
}

start_one() {
  local instance
  if [[ -z ${CLOUD_CREDENTIALS:-} || -z ${CLOUD_PROJECT:-} || -z ${CLOUD_ZONE:-} || -z ${RUNNER_INSTANCES:-} ]]; then
    return 1
  fi
  local key
  key=$(mktemp)
  printf '%s\n' "$CLOUD_CREDENTIALS" > "$key"
  gcloud auth activate-service-account --key-file="$key" >/dev/null
  rm -f "$key"
  while read -r instance; do
    [[ -z $instance ]] && continue
    if start_spot "$instance" && wait_online; then
      return 0
    fi
  done <<< "$RUNNER_INSTANCES"
  return 1
}

pick() {
  if [[ ${SELF_HOSTED:-} != true ]]; then
    hosted "Hosted: self-hosted is off."
    return
  fi

  local repo_visibility
  repo_visibility=$(visibility || true)
  if [[ $repo_visibility == public || -z $repo_visibility ]]; then
    hosted "Hosted: a public repository never uses a self-hosted runner." warn
    return
  fi

  if [[ ${HEAD_REPOSITORY:-$GITHUB_REPOSITORY} != "$GITHUB_REPOSITORY" ]]; then
    hosted "Hosted: a fork pull request never uses a self-hosted runner." warn
    return
  fi

  if online_runner; then
    choose "$self_hosted_label" "Self-hosted: a matching runner is online."
    return
  fi

  if [[ ${MAY_START:-} == true ]] && start_one; then
    choose "$self_hosted_label" "Self-hosted: started a spot instance and its runner is online."
    return
  fi

  if [[ ${MAY_START:-} == true ]]; then
    hosted "Hosted: no spot runner came online." warn
  else
    hosted "Hosted: no matching runner is online." warn
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  pick
fi
