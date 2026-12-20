#!/usr/bin/env bash
set -euo pipefail
test -s .public-feed/latest-findings.json
node -e "JSON.parse(require('fs').readFileSync('.public-feed/latest-findings.json','utf8'))"
TMP=$(mktemp -d)
cp .public-feed/latest-findings.json "$TMP/latest-findings.json"
cd "$TMP"
git init -q
git checkout -q --orphan feed
git add latest-findings.json
git -c user.name="github-actions[bot]" -c user.email="41898282+github-actions[bot]@users.noreply.github.com" commit -q -m "Update public findings feed"
git remote add origin "https://x-access-token:${GITHUB_TOKEN}@github.com/${GITHUB_REPOSITORY}.git"
git push -f origin feed
