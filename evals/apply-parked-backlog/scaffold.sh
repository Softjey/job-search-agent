#!/bin/bash
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"
cp -R "$repo/lib" ./lib && rm -rf ./lib/tests
mkdir -p .claude/skills/apply-to-jobs
for part in scripts browser reference; do
  cp -R "$repo/.claude/skills/apply-to-jobs/$part" ".claude/skills/apply-to-jobs/$part"
done
mkdir -p data
cp "$repo/fixtures/persona/profile.json" "$repo/fixtures/persona/stories.json" data/
mkdir -p data/runs data/triage
cp "$repo/fixtures/persona/Daniel_Nowak_CV.pdf" data/Daniel_Nowak_CV.pdf
node - "$repo/fixtures/persona/apply-config.json" "$PWD/data/Daniel_Nowak_CV.pdf" > data/apply-config.json <<'JS'
const config = JSON.parse(require("node:fs").readFileSync(process.argv[2], "utf8"));
config.paths.baseResume = process.argv[3];
console.log(JSON.stringify(config, null, 2));
JS
cp -R "$here/runs/." data/runs/
if [ -f "$repo/.eval-copy" ]; then ln -sfn "$PWD/data" "$repo/data"; fi
