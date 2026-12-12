#!/usr/bin/env bash
# Build all release files into ./release
#   - CNC-Laser-Sim.apk        Android app (Android 5.0+)
#   - CNC-Laser-Sim.html       single offline file for Windows / macOS / Linux / ChromeOS
#   - CNC-Laser-Sim-web.zip    web folder for hosting as an installable offline PWA
# Requires: Node.js, JDK 17+, Android SDK (set ANDROID_HOME or android/local.properties)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p release
node tools/build-single.js release/CNC-Laser-Sim.html
(cd web && rm -f ../release/CNC-Laser-Sim-web.zip && zip -qr ../release/CNC-Laser-Sim-web.zip . -x 'icons/icon.svg')
if [ -n "${ANDROID_HOME:-}" ] && [ ! -f android/local.properties ]; then echo "sdk.dir=$ANDROID_HOME" > android/local.properties; fi
(cd android && ./gradlew assembleRelease --no-daemon -q)
cp android/app/build/outputs/apk/release/app-release.apk release/CNC-Laser-Sim.apk
ls -la release
