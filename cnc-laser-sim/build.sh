#!/usr/bin/env bash
# Build all release files into ./release
#   - G-code-Sim-3D.apk        Android app (Android 5.0+)
#   - G-code-Sim-3D.html       single offline file for Windows / macOS / Linux / ChromeOS
#   - G-code-Sim-3D-web.zip    web folder for hosting as an installable offline PWA
# Requires: Node.js, JDK 17+, Android SDK (set ANDROID_HOME or android/local.properties)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p release
node tools/build-single.js release/G-code-Sim-3D.html
(cd web && rm -f ../release/G-code-Sim-3D-web.zip && zip -qr ../release/G-code-Sim-3D-web.zip . -x 'icons/icon.svg')
if [ -n "${ANDROID_HOME:-}" ] && [ ! -f android/local.properties ]; then echo "sdk.dir=$ANDROID_HOME" > android/local.properties; fi
(cd android && ./gradlew assembleRelease --no-daemon -q)
cp android/app/build/outputs/apk/release/app-release.apk release/G-code-Sim-3D.apk
ls -la release
