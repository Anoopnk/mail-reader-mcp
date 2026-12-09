#!/bin/bash
# Builds "Mail Reader MCP Helper.app" and signs it ad hoc with the hardened runtime.
#
# The helper's policy is fixed here, at build time, from the MAIL_READER_* variables (at least MAIL_READER_ACCOUNTS):
#   MAIL_READER_ACCOUNTS='Work,Corp' npm run build:helper
# To change accounts, the attachment folder or types, check_new_mail or the security-mail rule: rebuild.
# An ad-hoc signature changes with every build, so macOS asks for the Mail permission again after a rebuild.
#
# HELPER_BUILD_DIR: where to build (default: helper/build).
set -euo pipefail
cd "$(dirname "$0")"

BUILD="${HELPER_BUILD_DIR:-build}"
APP="$BUILD/Mail Reader MCP Helper.app"
TOOLS=/Library/Developer/CommandLineTools
SWIFTC="$TOOLS/usr/bin/swiftc"
SDK="$TOOLS/SDKs/MacOSX.sdk"
if [ ! -x "$SWIFTC" ]; then SWIFTC="$(xcrun --find swiftc)"; SDK="$(xcrun --show-sdk-path)"; fi

rm -rf "$BUILD"
mkdir -p "$APP/Contents/MacOS" "$BUILD/module-cache"

# Syntax check against Mail's scripting dictionary (compiles only, runs nothing).
osacompile -o "$BUILD/syntax-check.scpt" Resources/MailScripts.applescript
rm -f "$BUILD/syntax-check.scpt"

# Script, policy and word list become constants of the executable; nothing is loaded from a file at run time.
node generate.ts "$BUILD/Generated.swift"
"$SWIFTC" -O -sdk "$SDK" -module-cache-path "$BUILD/module-cache" -o "$APP/Contents/MacOS/mail-reader-helper" \
  main.swift Security.swift "$BUILD/Generated.swift"
rm -rf "$BUILD/module-cache" "$BUILD/Generated.swift"
cp Info.plist "$APP/Contents/Info.plist"

codesign --force --sign - --options runtime --entitlements entitlements.plist --identifier local.mail-reader-mcp.helper "$APP"
codesign --verify --strict "$APP"
echo "built: $(cd "$BUILD" && pwd)/Mail Reader MCP Helper.app"
