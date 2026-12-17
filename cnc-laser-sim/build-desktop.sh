#!/usr/bin/env bash
# Windows desktop build (built on Linux, no Wine needed):
#   release/G-code-Sim-3D-Setup.exe        installer (per user, Start menu + desktop shortcuts for
#                                          "G-code Sim 3D" and "G-code Sim Studio", uninstaller)
#   release/G-code-Sim-3D-Windows-portable.zip   unzip and run "G-code Sim 3D.exe" (no install)
#   release/G-code-Sim-3D-Setup-Lite.exe   small installer (~2 MB) that opens the apps in Microsoft Edge
# Packs web/ (classic) and web2/ (Studio) as they are; it does not change them.
# Requires: Node.js 18+, Python 3 with Pillow, makensis (apt install nsis), zip.
set -euo pipefail
cd "$(dirname "$0")"
D=desktop; B=$D/build
VERSION=$(node -p "require('./$D/package.json').version")
EV=$(node -p "require('./$D/package.json').config.electronVersion")
(cd $D && npm install --no-audit --no-fund --silent)
rm -rf "$B" && mkdir -p "$B/app"
cp $D/main.js $D/package.json "$B/app/"
node -e "const p=require('./$B/app/package.json');delete p.devDependencies;delete p.config;require('fs').writeFileSync('$B/app/package.json',JSON.stringify(p,null,2))"
cp -r web web2 "$B/app/"
rm -f "$B/app/web/sw.js" "$B/app/web2/sw.js"
# icons (.ico from the app icons)
python3 - "$B" <<'PY'
import sys
from PIL import Image
b = sys.argv[1]
for name, src in [('icon-classic', 'web/icons/icon-512.png'), ('icon-studio', 'web2/icons/icon-512.png')]:
    Image.open(src).convert('RGBA').save(f'{b}/{name}.ico', sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])
PY
(cd $D && npx --no-install electron-packager build/app "G-code Sim 3D" --platform=win32 --arch=x64 \
  --electron-version="$EV" --out build/pack --overwrite --asar --app-version="$VERSION" --quiet)
P="$B/pack/G-code Sim 3D-win32-x64"
# keep only the Thai and English Chromium UI languages (smaller download)
find "$P/locales" -name '*.pak' ! -name 'th.pak' ! -name 'en-US.pak' -delete
node $D/set-exe-info.js "$P/G-code Sim 3D.exe" "$B/icon-classic.ico" "$VERSION" "G-code Sim 3D"
cp "$B/icon-classic.ico" "$B/icon-studio.ico" "$P/"
mkdir -p release
makensis -V2 -DVERSION="$VERSION" -DSRCDIR="$PWD/$P" -DICON="$PWD/$B/icon-classic.ico" -DOUTFILE="$PWD/release/G-code-Sim-3D-Setup.exe" $D/installer.nsi
rm -f release/G-code-Sim-3D-Windows-portable.zip
(cd "$B/pack" && mv "G-code Sim 3D-win32-x64" "G-code Sim 3D" && zip -9qry "$OLDPWD/release/G-code-Sim-3D-Windows-portable.zip" "G-code Sim 3D")
ls -la release/G-code-Sim-3D-Setup.exe release/G-code-Sim-3D-Windows-portable.zip

# small installer (about 2 MB): same web apps, opened in a Microsoft Edge app window
L="$B/lite"; mkdir -p "$L"
cp -r web web2 "$L/"; rm -f "$L/web/sw.js" "$L/web2/sw.js"
cp "$B/icon-classic.ico" "$B/icon-studio.ico" "$L/"
makensis -V2 -DVERSION="$VERSION" -DSRCDIR="$PWD/$L" -DICON="$PWD/$B/icon-classic.ico" -DOUTFILE="$PWD/release/G-code-Sim-3D-Setup-Lite.exe" $D/installer-lite.nsi
ls -la release/G-code-Sim-3D-Setup-Lite.exe
