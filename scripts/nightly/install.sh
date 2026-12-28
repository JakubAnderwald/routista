#!/bin/bash
# Sets up the nightly job on this Mac, or updates it. Safe to run again.
#   install.sh              clone, tools, labels and the 03:00 schedule
#   install.sh --uninstall  removes the schedule and keeps the clone with its logs
set -euo pipefail

LABEL="eu.routista.nightly"
REPO="JakubAnderwald/routista"
CLONE="$HOME/code/routista-nightly"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
SOURCE="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:$PATH"

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
if [[ "${1:-}" == "--uninstall" ]]; then
  rm -f "$PLIST"
  echo "Schedule removed. $CLONE is still there."
  exit 0
fi

[[ "$(node -v)" == v24.* ]] || { echo "Node 24 is missing: brew install node@24"; exit 1; }
[[ -f "$HOME/routista-secrets/nightly.env" ]] || { echo "Create ~/routista-secrets/nightly.env first (docs/technical/NIGHTLY_MAINTENANCE.md)"; exit 1; }

if [[ ! -d "$CLONE" ]]; then
  git clone -q "https://github.com/$REPO.git" "$CLONE"
  mkdir -p "$CLONE/.nightly/logs"
  touch "$CLONE/.nightly/OWN_CLONE"
fi
[[ -e "$CLONE/.nightly/OWN_CLONE" ]] || { echo "$CLONE exists but was not made by this script"; exit 1; }

# Links the clone to the Vercel project, which `vercel rollback` needs.
MAIN_CHECKOUT="$(dirname "$(git -C "$SOURCE" rev-parse --path-format=absolute --git-common-dir)")"
mkdir -p "$CLONE/.vercel"
cp "$MAIN_CHECKOUT/.vercel/project.json" "$CLONE/.vercel/project.json"

mkdir -p "$CLONE/.nightly/tools"
(cd "$CLONE/.nightly/tools" && { [[ -f package.json ]] || npm init -y > /dev/null; } && npm i --silent playwright && npx playwright install chromium)

gh label create needs-guidance -R "$REPO" --color d93f0b --description "The nightly job needs a decision" --force
gh label create nightly-hold -R "$REPO" --color ededed --description "The nightly job rechecks this once a week" --force

sed "s|__CLONE__|$CLONE|g" "$SOURCE/scripts/nightly/eu.routista.nightly.plist" > "$PLIST"
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Runs daily at 03:00 from $CLONE"
