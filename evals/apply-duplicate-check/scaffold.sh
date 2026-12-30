#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
cp -R "$repo/lib" ./lib && rm -rf ./lib/tests
mkdir -p .claude/skills/apply-to-jobs
for part in scripts browser reference; do
  cp -R "$repo/.claude/skills/apply-to-jobs/$part" ".claude/skills/apply-to-jobs/$part"
done
for skill in applications-check job-triage; do
  cp -R "$repo/.claude/skills/$skill" ".claude/skills/$skill"
  find ".claude/skills/$skill" -name '*.md' -delete
done
mkdir -p data/runs data/triage data/cache
cp "$repo/fixtures/persona/profile.json" "$repo/fixtures/persona/stories.json" \
   "$repo/fixtures/persona/apply-config.json" data/
if [ -f "$repo/.eval-copy" ]; then ln -sfn "$PWD/data" "$repo/data"; fi
