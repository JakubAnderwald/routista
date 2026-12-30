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
export PATH="$CLONE/.nightly/tools/node/bin:/opt/homebrew/bin:$PATH"

# The official build, which brings its own libraries. Homebrew's Node shares some with other
# packages and stops working whenever one of those is upgraded.
install_node() {
  local tools="$1" base="https://nodejs.org/dist/latest-v26.x" tmp file
  tmp="$(mktemp -d)"
  curl -fsS "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  file="$(awk '/-darwin-arm64\.tar\.gz$/ {print $2}' "$tmp/SHASUMS256.txt")"
  curl -fsS "$base/$file" -o "$tmp/$file"
  (cd "$tmp" && grep " $file\$" SHASUMS256.txt | shasum -a 256 -c -)
  mkdir -p "$tools/node.new"
  tar -xzf "$tmp/$file" -C "$tools/node.new" --strip-components 1
  rm -rf "$tools/node" "$tmp"
  mv "$tools/node.new" "$tools/node"
}

if [[ "${1:-}" == "--uninstall" ]]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  rm -f "$PLIST"
  echo "Schedule removed. $CLONE is still there."
  exit 0
fi

[[ -f "$HOME/routista-secrets/nightly.env" ]] || { echo "Create ~/routista-secrets/nightly.env first (docs/technical/NIGHTLY_MAINTENANCE.md)"; exit 1; }

if [[ ! -d "$CLONE" ]]; then
  git clone -q "https://github.com/$REPO.git" "$CLONE"
  mkdir -p "$CLONE/.nightly/logs"
  touch "$CLONE/.nightly/OWN_CLONE"
fi
[[ -e "$CLONE/.nightly/OWN_CLONE" ]] || { echo "$CLONE exists but was not made by this script"; exit 1; }

# Links the clone to the Vercel project, which merge.mjs needs to deploy and roll back.
MAIN_CHECKOUT="$(dirname "$(git -C "$SOURCE" rev-parse --path-format=absolute --git-common-dir)")"
mkdir -p "$CLONE/.vercel"
[[ "$MAIN_CHECKOUT" == "$CLONE" ]] || cp "$MAIN_CHECKOUT/.vercel/project.json" "$CLONE/.vercel/project.json"

mkdir -p "$CLONE/.nightly/tools"
install_node "$CLONE/.nightly/tools"
[[ "$(node -v)" == v26.* ]] || { echo "Node 26 did not install"; exit 1; }
(cd "$CLONE/.nightly/tools" && { [[ -f package.json ]] || npm init -y > /dev/null; } && npm i --silent playwright && npx playwright install chromium)

gh label create needs-guidance -R "$REPO" --color d93f0b --description "The nightly job needs a decision" --force
gh label create nightly-hold -R "$REPO" --color ededed --description "The nightly job rechecks this once a week" --force

# Last, so a failure above leaves an existing schedule running.
mkdir -p "$(dirname "$PLIST")"
sed "s|__CLONE__|$CLONE|g" "$SOURCE/scripts/nightly/eu.routista.nightly.plist" > "$PLIST"
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo "Installed. Runs daily at 03:00 from $CLONE"
