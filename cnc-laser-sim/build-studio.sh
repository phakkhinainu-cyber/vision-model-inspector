#!/usr/bin/env bash
# Build the G-code Sim Studio release files into ./release (the classic app is built by build.sh
# and is not touched here):
#   - G-code-Sim-Studio.apk       Android app (Android 5.0+), installs next to the classic app
#   - G-code-Sim-Studio.html      single offline file for any computer
#   - G-code-Sim-Studio-web.zip   web folder for hosting as an installable offline PWA
# Requires: Node.js, JDK 17+, Android SDK (set ANDROID_HOME or android-studio/local.properties)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p release
node tools/build-single-studio.js release/G-code-Sim-Studio.html
(cd web2 && rm -f ../release/G-code-Sim-Studio-web.zip && zip -qr ../release/G-code-Sim-Studio-web.zip . -x 'icons/icon.svg')
if [ -n "${ANDROID_HOME:-}" ] && [ ! -f android-studio/local.properties ]; then echo "sdk.dir=$ANDROID_HOME" > android-studio/local.properties; fi
(cd android-studio && ./gradlew assembleRelease --no-daemon -q)
cp android-studio/app/build/outputs/apk/release/app-release.apk release/G-code-Sim-Studio.apk
ls -la release
