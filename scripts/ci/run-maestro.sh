#!/usr/bin/env bash
# Runs the Maestro flows every vendor has, plus the ones only the vendor under test has.
# Needs APP_VARIANT (the vendor) and APP_ID (its Android package, or its iOS bundle id). Its own file because the
# emulator action runs a script one line at a time. APP_ID and, when the app has one, APP_SCHEME (its URL scheme, for
# deep links) reach the flows as `${APP_ID}` and `${APP_SCHEME}`; device-apk and device-ios-app read both from the
# app's resolved Expo config, so they carry the app environment's suffix (`.dev`).
#
# Where the flows are: a project with `.maestro/flows/` keeps every flow there. A project without it keeps one folder
# per feature, `.maestro/<feature>/*.yml`; a folder whose name starts with `_` (shared subflows) is not run on its own.
# Either way, `vendors/<vendor>/maestro/*.yml` is added.
#
# Each flow runs on its own, after the app has been stopped and Android has had a few seconds
# to close its window. A flow starts by clearing the app's data; when the previous flow left the
# app open, Android's clean-up of that old window killed the freshly launched app, and the flow
# saw a blank screen. Each flow writes its screenshots and logs to `maestro-output/<flow>/`, so the
# artifact names them by flow instead of by Maestro's timestamps. A flow that passed keeps its screenshots and loses
# its logs: nobody reads them, and they were most of an artifact that filled the organization's storage quota. A flow
# that failed keeps everything.
#
# With MAESTRO_PLATFORM=ios it runs on the simulator in IOS_UDID, and only the flows whose config section tags
# them `ios`: a flow written for Android (its text, its system dialogs) is opted in once it passes on iOS. With
# MAESTRO_ALL_FLOWS=true it runs every flow, tagged or not, which the iOS regression uses to find the
# flows that could be tagged.
#
# Each flow that runs gets a line in `maestro-output/flows.tsv`: its file name without `.yml`, its path, its `name:`
# (the file name when it has none) and its tags, separated by tabs (tags by commas). The Jira evidence reads it to
# list the flows with links to their files and the acceptance criteria their tags name.
#
# MAESTRO_TAGS (tags separated by spaces or commas) keeps only the flows with at least one of them; empty runs them
# all. MAESTRO_EXCLUDE_TAGS drops the flows with any of them, as the PR checks do with `nightly`.
set -euo pipefail

platform="${MAESTRO_PLATFORM:-android}"
all_flows="${MAESTRO_ALL_FLOWS:-false}"
include_value="${MAESTRO_TAGS:-}"
exclude_value="${MAESTRO_EXCLUDE_TAGS:-}"
# Split on spaces and commas. macOS's bash 3.2 treats an empty array as unset under `set -u`, so the arrays are only
# expanded after their length is checked.
read -r -a include_tags <<< "${include_value//,/ }" || true
read -r -a exclude_tags <<< "${exclude_value//,/ }" || true

flow_env=(-e "APP_ID=$APP_ID")
if [ -n "${APP_SCHEME:-}" ]; then flow_env+=(-e "APP_SCHEME=$APP_SCHEME"); fi

shopt -s nullglob
if [ -d .maestro/flows ]; then
  flows=(.maestro/flows/*.yml)
else
  flows=()
  for folder in .maestro/*/; do
    case "$(basename "$folder")" in _*) continue ;; esac
    flows+=("$folder"*.yml)
  done
fi
if [ -d "vendors/$APP_VARIANT/maestro" ]; then
  flows+=("vendors/$APP_VARIANT/maestro"/*.yml)
fi
shopt -u nullglob

# True when the flow's config section, before its `---` line, has the tag (`tags: [a, b]` or `- b`).
has_tag() {
  local tag="$2"
  sed -n '1,/^---/p' "$1" |
    grep -Eq "^[[:space:]]*-[[:space:]]*${tag}[[:space:]]*\$|^[[:space:]]*tags:.*[^a-zA-Z0-9_-]${tag}([^a-zA-Z0-9_-]|\$)"
}

has_any_tag() {
  local flow="$1"
  shift
  local tag
  for tag in "$@"; do
    has_tag "$flow" "$tag" && return 0
  done
  return 1
}

# The flow's `name:` and its tags, from the config section before `---`, separated by the unit separator (0x1f):
# a tab would be read as whitespace, which drops an empty name.
flow_details() {
  awk '
    /^---/ { exit }
    /^name:/ { value = $0; sub(/^name:[ \t]*/, "", value); name = value; listing = 0; next }
    /^tags:/ {
      value = $0; sub(/^tags:[ \t]*/, "", value)
      if (value ~ /^\[/) { gsub(/[][ \t]/, "", value); tags = value; listing = 0 } else { listing = 1 }
      next
    }
    listing && /^[ \t]*-[ \t]*/ {
      value = $0; sub(/^[ \t]*-[ \t]*/, "", value); gsub(/[ \t]/, "", value)
      tags = (tags == "" ? value : tags "," value); next
    }
    { listing = 0 }
    END { printf "%s\037%s\n", name, tags }
  ' "$1"
}

mkdir -p maestro-output
: > maestro-output/flows.tsv

failed=0
ran=0
for flow in ${flows[@]+"${flows[@]}"}; do
  name=$(basename "$flow" .yml)
  if [ "${#include_tags[@]}" -gt 0 ] && ! has_any_tag "$flow" "${include_tags[@]}"; then
    echo "Not affected by this change, skipped: $flow"
    continue
  fi
  if [ "${#exclude_tags[@]}" -gt 0 ] && has_any_tag "$flow" "${exclude_tags[@]}"; then
    echo "Excluded by its tags, skipped: $flow"
    continue
  fi
  output="maestro-output/$name"
  passed=true
  if [ "$platform" = ios ]; then
    if [ "$all_flows" != true ] && ! has_tag "$flow" ios; then
      echo "Not tagged ios, skipped: $flow"
      continue
    fi
    xcrun simctl terminate "$IOS_UDID" "$APP_ID" 2>/dev/null || true
    sleep 2
    maestro --device "$IOS_UDID" test "${flow_env[@]}" "$flow" --format junit --output "maestro-report-$name.xml" \
      --test-output-dir "$output" || passed=false
  else
    adb shell am force-stop "$APP_ID"
    sleep 3
    maestro test "${flow_env[@]}" "$flow" --format junit --output "maestro-report-$name.xml" \
      --test-output-dir "$output" || passed=false
  fi
  if [ "$passed" = true ]; then
    if [ -d "$output" ]; then find "$output" -type f -name '*.log' -delete; fi
  else
    failed=1
  fi
  IFS=$'\037' read -r title tags <<< "$(flow_details "$flow")" || true
  printf '%s\t%s\t%s\t%s\n' "$name" "$flow" "${title:-$name}" "$tags" >> maestro-output/flows.tsv
  ran=$((ran + 1))
done

if [ "$ran" -eq 0 ]; then
  echo "::warning::No Maestro flow ran on $platform. On iOS, tag ios the flows that pass there; with MAESTRO_TAGS, tag the flows the change affects."
fi
exit "$failed"
