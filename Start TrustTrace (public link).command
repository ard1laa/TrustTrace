#!/bin/zsh
# Double-click in Finder to start TrustTrace WITH A PUBLIC LINK (any phone, any internet) (isolated demo:
# synthetic data only; never the project .env or the real database).
# Starts the website, server and local blockchain, opens the browser, and
# keeps showing the address for iPad/phones (it updates when the Wi-Fi changes).
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then echo "Node.js was not found. Install it from https://nodejs.org"; read -r "?Press Return to close."; exit 1; fi
node scripts/demo.mjs booth --public "$@"
echo
read -r "?Press Return to close this window (TrustTrace keeps running)."
