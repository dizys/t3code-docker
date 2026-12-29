#!/usr/bin/env bash
set -euo pipefail

# The PR image can finish before upload-artifact finalizes the archive.
name="native-$1-$2"
url="repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?name=$name"
for ((attempt=0; attempt<180; attempt++)); do
  if [[ $(gh api "$url" --jq '.artifacts[].name') == "$name" ]]; then
    exit 0
  fi
  sleep 10
done
echo "Timed out waiting for $name in run $GITHUB_RUN_ID" >&2
exit 1
