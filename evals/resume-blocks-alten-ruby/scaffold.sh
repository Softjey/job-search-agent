#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
persona="$repo/fixtures/persona"
mkdir -p data
cp "$persona/skills.csv" "$persona/CV_Base.html" "$persona/resume-config.json" data/
if [ -f "$repo/.eval-copy" ]; then ln -sfn "$PWD/data" "$repo/data"; fi
cp "$persona/vacancies/$(basename "$here" | sed 's/^resume-blocks-//').md" ./vacancy.md
cp -R "$repo/lib" ./lib && rm -rf ./lib/tests
for dir in "$repo"/.claude/skills/*/; do
  name="$(basename "$dir")"
  mkdir -p ".claude/skills/$name"
  find "$dir" -maxdepth 1 -name '*.mts' -exec cp {} ".claude/skills/$name/" \;
done
# the skill names this agent without the plugin prefix
mkdir -p .claude/agents
cp "$repo/.claude/agents/resume-writer.md" .claude/agents/
