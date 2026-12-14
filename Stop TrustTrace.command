#!/bin/zsh
# Double-click in Finder to stop TrustTrace (server + local blockchain). Data is kept.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
node scripts/demo.mjs booth-stop
echo
read -r "?Press Return to close."
