# Facebook-Agent: chair lot scanner

Watches Facebook Marketplace for bulk church, banquet and chiavari chair lots around Chicago and sends each new one to Telegram right away.

## Mac mini setup (once)

1. Stop the old scanner if it's running in a Terminal window (Control+C).
2. Get this folder as a git clone and bring over your saved data (Telegram link, seen listings, AI key, Facebook sign-in):
   ```
   cd ~
   git clone https://github.com/AbbasHaq99/Facebook-Agent.git
   cp -R PATH/TO/OLD/FOLDER/data Facebook-Agent/
   cd Facebook-Agent
   ./setup-mac.sh
   ```
3. That's it. The scanner now runs in the background, starts by itself after a restart, and pulls new versions from GitHub every minute. Telegram shows "Scanner started (version …)" after each update.

## Everyday

- See what it's doing: `tail -f data/scanner.log`
- Stop it: `launchctl bootout gui/$(id -u)/com.chairscanner`
- Start it again: `./setup-mac.sh`
- Other one-time commands (`--telegram`, `--login`, `--ai-key`): see the top of `scan.js`. Stop the background scanner first if a command opens a browser window.

## How updates reach the Mac mini

Anything merged into `main` on GitHub is live on the Mac mini within about a minute. Don't edit files in the Mac mini's folder by hand, because that blocks updates (the log will say so).
