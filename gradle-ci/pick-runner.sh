#!/usr/bin/env bash
# Chooses the Gradle job's runner. Hosted unless a private caller opted in and a matching runner is online.
set -euo pipefail

hosted_label=${HOSTED_LABEL:-ubuntu-latest}
self_hosted_label=${SELF_HOSTED_LABEL:-self-hosted}
up_host=''
offline_hosts=' '
stockouts=''
start_failure=''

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
  jq -es --arg label "$self_hosted_label" \
    '[.[].runners[]? | select(.status == "online") | .labels[]?.name] | index($label) != null' \
    <<< "$runners" | grep -qx true
}

online_named() {
  local token=${RUNNER_STATUS_TOKEN:-} name=$1
  if [[ -z $token ]]; then
    return 1
  fi
  local runners
  runners=$(GH_TOKEN=$token gh api --paginate "repos/${GITHUB_REPOSITORY}/actions/runners")
  jq -es --arg name "$name" --arg label "$self_hosted_label" \
    '[.[].runners[]? | select(.status == "online" and .name == $name and ([.labels[]?.name] | index($label) != null))] | length > 0' \
    <<< "$runners" | grep -qx true
}

spot_status() {
  local json
  json=$(gcloud compute instances describe "$1" --project "$CLOUD_PROJECT" --zone "$CLOUD_ZONE" --format=json) || return 1
  jq -er 'select(.scheduling.provisioningModel == "SPOT" or .scheduling.preemptible == true) | .status // "UNKNOWN"' <<< "$json"
}

is_up() {
  [[ $1 == RUNNING || $1 == PROVISIONING || $1 == STAGING ]]
}

is_stockout() {
  grep -qF -e RESOURCE_POOL_EXHAUSTED -e POOL_CAPACITY_INSUFFICIENT \
    -e 'does not have enough resources available' -e 'is currently unavailable in the' <<< "$1"
}

# Every start path goes through here. A VM that is not spot is never started, and nothing is created as STANDARD.
start_spot() {
  local instance=$1 status output described=0
  status=$(spot_status "$instance") || described=$?
  if ((described != 0)); then
    start_failure="${instance} was not started: it is not a spot instance."
    if ((described == 1)); then
      start_failure="${instance} was not started: it could not be described."
    fi
    echo "$start_failure"
    return 1
  fi
  if is_up "$status"; then
    echo "${instance} is already up: ${status}."
    return 0
  fi
  if output=$(gcloud compute instances start "$instance" --project "$CLOUD_PROJECT" --zone "$CLOUD_ZONE" 2>&1); then
    printf '%s\n' "$output"
    return 0
  fi
  printf '%s\n' "$output"
  if is_stockout "$output"; then
    start_failure="${instance} did not start: no spot capacity in ${CLOUD_ZONE}."
    echo "$start_failure"
    return 2
  fi
  start_failure="${instance} did not start: gcloud refused the start."
  echo "$start_failure"
  return 1
}

other_host_up() {
  local candidate status
  while read -r candidate; do
    if [[ -z $candidate || $candidate == "$1" || $offline_hosts == *" ${candidate} "* ]]; then
      continue
    fi
    if status=$(spot_status "$candidate") && is_up "$status"; then
      up_host=$candidate
      return 0
    fi
  done <<< "$RUNNER_INSTANCES"
  return 1
}

start_or_route() {
  local instance=$1 result
  while true; do
    result=0
    start_spot "$instance" || result=$?
    if ((result != 2)); then
      up_host=$instance
      return "$result"
    fi
    if other_host_up "$instance"; then
      echo "Waiting for ${up_host} instead of spot capacity."
      stockouts+=" ${start_failure}"
      return 0
    fi
    if ((SECONDS + ${SPOT_SLEEP:-20} >= STOCKOUT_DEADLINE)); then
      stockouts+=" ${start_failure}"
      return 1
    fi
    sleep "${SPOT_SLEEP:-20}"
  done
}

wait_online() {
  local deadline=$((SECONDS + ${WAIT_SECONDS:-180}))
  if [[ -n ${START_DEADLINE:-} && $START_DEADLINE -lt $deadline ]]; then
    deadline=$START_DEADLINE
  fi
  while ((SECONDS < deadline)); do
    if online_runner; then
      return 0
    fi
    sleep "${WAIT_SLEEP:-5}"
  done
  online_runner
}

wait_named() {
  local instance ready missing=0 deadline=$((SECONDS + ${WAIT_SECONDS:-180}))
  while read -r instance; do
    [[ -z $instance ]] && continue
    ready=false
    while ((SECONDS < deadline)); do
      if online_named "$instance"; then
        ready=true
        break
      fi
      sleep "${WAIT_SLEEP:-5}"
    done
    if [[ $ready != true ]] && ! online_named "$instance"; then
      echo "::error::Runner ${instance} did not come online."
      missing=1
    fi
  done <<< "$1"
  return "$missing"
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
  START_DEADLINE=$((SECONDS + ${START_DEADLINE_SECONDS:-720}))
  STOCKOUT_DEADLINE=$((SECONDS + ${SPOT_WAIT_SECONDS:-300}))
  local latest=$((START_DEADLINE - ${WAIT_SECONDS:-180}))
  if ((STOCKOUT_DEADLINE > latest)); then
    STOCKOUT_DEADLINE=$latest
  fi
  while read -r instance; do
    if [[ -z $instance || $offline_hosts == *" ${instance} "* ]]; then
      continue
    fi
    if ((SECONDS >= START_DEADLINE)); then
      return 1
    fi
    if start_or_route "$instance"; then
      if wait_online; then
        return 0
      fi
      offline_hosts+="${up_host} "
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
  repo_visibility=$(visibility) || repo_visibility=''
  if [[ -z $repo_visibility ]]; then
    hosted "Hosted: the repository visibility could not be read." warn
    return
  fi
  if [[ $repo_visibility != private && $repo_visibility != internal ]]; then
    hosted "Hosted: a public repository never uses a self-hosted runner." warn
    return
  fi

  if [[ -z ${HEAD_REPOSITORY:-} || $HEAD_REPOSITORY != "$GITHUB_REPOSITORY" ]]; then
    hosted "Hosted: a fork pull request never uses a self-hosted runner." warn
    return
  fi

  if [[ -z ${RUNNER_STATUS_TOKEN:-} ]] || ! GH_TOKEN=$RUNNER_STATUS_TOKEN gh api "repos/${GITHUB_REPOSITORY}/actions/runners" >/dev/null; then
    hosted "Hosted: RUNNER_STATUS_TOKEN is missing or cannot list runners." warn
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
    hosted "Hosted: no spot runner came online.${stockouts}" warn
  else
    hosted "Hosted: no matching runner is online." warn
  fi
}

if [[ ${BASH_SOURCE[0]} == "$0" ]]; then
  pick
fi
