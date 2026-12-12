#!/bin/bash
# One-time setup on the Mac mini. Run it from inside the Facebook-Agent folder:
#   ./setup-mac.sh
# It installs what the scanner needs and starts it as a background service that
# - starts by itself when the Mac starts or you log in
# - restarts if it ever stops
# - pulls new versions from GitHub every minute (see run.js)
# Safe to run again at any time.
set -e
cd "$(dirname "$0")"
DIR="$(pwd)"
LABEL="com.chairscanner"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

if [ ! -d .git ]; then
  echo "This folder is not a git clone, so it can't update itself."
  echo "Get it with:  git clone https://github.com/AbbasHaq99/Facebook-Agent.git"
  exit 1
fi
NODE="$(command -v node || true)"
if [ -z "$NODE" ]; then echo "Node.js is not installed. Get it from https://nodejs.org and run this again."; exit 1; fi

echo "Installing packages..."
npm install --no-audit --no-fund
npx playwright install chromium
mkdir -p data

cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$NODE</string><string>$DIR/run.js</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>EnvironmentVariables</key><dict>
    <key>PATH</key><string>$(dirname "$NODE"):/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$DIR/data/scanner.log</string>
  <key>StandardErrorPath</key><string>$DIR/data/scanner.log</string>
</dict></plist>
PLIST

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
echo
echo "The chair scanner is running in the background and will update itself from GitHub."
echo "See what it's doing:  tail -f \"$DIR/data/scanner.log\""
echo "Stop it:              launchctl bootout gui/\$(id -u)/$LABEL"
echo "Start it again:       ./setup-mac.sh"
