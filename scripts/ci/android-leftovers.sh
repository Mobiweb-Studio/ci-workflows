#!/usr/bin/env bash
# Stops what an earlier Android job of this runner left running, before this job starts its emulator.
#
# On a persistent runner a cancelled job can leave its processes behind: the emulator action's script, the
# `run-maestro.sh` loop, the Maestro CLI and the emulator itself. A leftover Maestro keeps writing its session line
# (`ANDROID_emulator-5554_<id>`) to `~/.maestro/sessions`. Maestro 2.10.0 treats any other line for the same device
# younger than 21 seconds as a running session, so it does not start its own driver, and every flow fails in about
# 100 ms with "Device server died during 'deviceInfo'" (mobile-dev-inc/maestro#3825). ICligo's M3 failed every
# flow that way for a day, with two such loops and several emulators left by cancelled jobs.
#
# A runner runs one job at a time, so at this point nothing under this runner's work folder belongs to this job:
# - the `run-maestro.sh` loops and Maestro CLIs whose command line names this runner's work folder (the folder above
#   RUNNER_TEMP) are stopped. Another runner on the same machine, such as the iOS one, has its own folder and is not
#   touched;
# - the emulators of the AVD the emulator action creates (ANDROID_AVD_NAME, `test` by default) are stopped. This
#   assumes one Android runner per machine, as two would also fight over the emulator's port 5554;
# - the `ANDROID_` lines of `~/.maestro/sessions` are removed. The `IOS_` lines are kept.
# On a GitHub-hosted runner, a new machine for each job, it finds nothing and changes nothing.
set -euo pipefail

: "${RUNNER_TEMP:?RUNNER_TEMP is not set}"
work=$(cd "$(dirname "$RUNNER_TEMP")" && pwd)
avd="${ANDROID_AVD_NAME:-test}"

# Sends TERM to the processes, waits up to 10 seconds for them to end, then sends KILL to the ones still there.
stop() {
  local what="$1"
  shift
  [ "$#" -gt 0 ] || return 0
  echo "Stopping $what left by an earlier job: $*"
  kill "$@" 2>/dev/null || true
  local tries=0 pid alive
  while [ "$tries" -lt 10 ]; do
    alive=""
    for pid in "$@"; do
      if kill -0 "$pid" 2>/dev/null; then alive="$alive $pid"; fi
    done
    [ -z "$alive" ] && return 0
    sleep 1
    tries=$((tries + 1))
  done
  # shellcheck disable=SC2086 # the pids are words
  kill -9 $alive 2>/dev/null || true
}

# The pids whose command line matches the extended regular expression, without this script's own.
pids_matching() {
  pgrep -f "$1" 2>/dev/null | grep -v "^$$\$" || true
}

# The loops first, so they do not start another Maestro once the running one is stopped.
# shellcheck disable=SC2046 # the pids are words
stop "Maestro runs" $(pids_matching "$work/.*run-maestro\.sh")
# shellcheck disable=SC2046
stop "Maestro CLIs" $(pids_matching "$work/.*maestro\.cli\.AppKt")
# shellcheck disable=SC2046
stop "emulators of the AVD $avd" $(pids_matching "qemu-system.* -avd $avd( |\$)")

sessions="$HOME/.maestro/sessions"
if [ -f "$sessions" ] && grep -q '^ANDROID_' "$sessions"; then
  echo "Removing the Android lines of $sessions:"
  grep '^ANDROID_' "$sessions" | cut -d= -f1
  grep -v '^ANDROID_' "$sessions" > "$sessions.tmp" || true
  mv "$sessions.tmp" "$sessions"
fi
