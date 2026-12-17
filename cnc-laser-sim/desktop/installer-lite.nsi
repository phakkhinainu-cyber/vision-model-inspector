; Small Windows installer (about 2 MB): installs the offline web apps and opens them in a window
; of Microsoft Edge (built into Windows 10/11) in app mode, so no browser engine is bundled.
Unicode true
!include "MUI2.nsh"
!include "WordFunc.nsh"
!include "LogicLib.nsh"

!define NAME "G-code Sim 3D"
!ifndef VERSION
  !define VERSION "1.6.1"
!endif
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GcodeSim3DLite"
!define FLAGS '--no-first-run --no-default-browser-check --user-data-dir="$LOCALAPPDATA\GcodeSim3D\edge-profile"'

Name "${NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\GcodeSim3D"
RequestExecutionLevel user
SetCompressor /SOLID lzma
BrandingText "G-code Sim 3D ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "${NAME}"
VIAddVersionKey "FileDescription" "G-code Sim 3D Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "MIT"

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_FUNCTION RunApp
!define MUI_FINISHPAGE_RUN_TEXT "เปิด G-code Sim 3D"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Thai"
!insertmacro MUI_LANGUAGE "English"

Var Edge
Var Url1
Var Url2

; find Microsoft Edge; empty = not found (then the default browser opens the page)
Function FindEdge
  ReadRegStr $Edge HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe" ""
  ${If} $Edge == ""
    ReadRegStr $Edge HKCU "SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\msedge.exe" ""
  ${EndIf}
  ${If} $Edge == ""
  ${AndIf} ${FileExists} "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe"
    StrCpy $Edge "$PROGRAMFILES32\Microsoft\Edge\Application\msedge.exe"
  ${EndIf}
  ${If} $Edge == ""
  ${AndIf} ${FileExists} "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe"
    StrCpy $Edge "$PROGRAMFILES64\Microsoft\Edge\Application\msedge.exe"
  ${EndIf}
  ${WordReplace} "$INSTDIR" "\" "/" "+" $0
  StrCpy $Url1 "file:///$0/web/index.html"
  StrCpy $Url2 "file:///$0/web2/index.html"
FunctionEnd

!macro AppShortcut LNK URL FILE ICO
  ${If} $Edge != ""
    CreateShortCut "${LNK}" "$Edge" '--app="${URL}" ${FLAGS}' "$INSTDIR\${ICO}"
  ${Else}
    CreateShortCut "${LNK}" "$INSTDIR\${FILE}" "" "$INSTDIR\${ICO}"
  ${EndIf}
!macroend

Function RunApp
  ${If} $Edge != ""
    Exec '"$Edge" --app="$Url1" ${FLAGS}'
  ${Else}
    ExecShell "open" "$INSTDIR\web\index.html"
  ${EndIf}
FunctionEnd

Section "G-code Sim 3D (จำเป็น)" SecMain
  SectionIn RO
  SetOutPath "$INSTDIR"
  File /r "${SRCDIR}\*.*"
  Call FindEdge
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateDirectory "$SMPROGRAMS\G-code Sim 3D"
  !insertmacro AppShortcut "$SMPROGRAMS\G-code Sim 3D\G-code Sim 3D.lnk" "$Url1" "web\index.html" "icon-classic.ico"
  !insertmacro AppShortcut "$SMPROGRAMS\G-code Sim 3D\G-code Sim Studio.lnk" "$Url2" "web2\index.html" "icon-studio.ico"
  CreateShortCut "$SMPROGRAMS\G-code Sim 3D\ถอนการติดตั้ง.lnk" "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "G-code Sim"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\icon-classic.ico"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "ไอคอนบนเดสก์ท็อป: G-code Sim 3D" SecDeskClassic
  !insertmacro AppShortcut "$DESKTOP\G-code Sim 3D.lnk" "$Url1" "web\index.html" "icon-classic.ico"
SectionEnd

Section "ไอคอนบนเดสก์ท็อป: G-code Sim Studio" SecDeskStudio
  !insertmacro AppShortcut "$DESKTOP\G-code Sim Studio.lnk" "$Url2" "web2\index.html" "icon-studio.ico"
SectionEnd

Section "Uninstall"
  Delete "$DESKTOP\G-code Sim 3D.lnk"
  Delete "$DESKTOP\G-code Sim Studio.lnk"
  RMDir /r "$SMPROGRAMS\G-code Sim 3D"
  RMDir /r "$INSTDIR"
  RMDir /r "$LOCALAPPDATA\GcodeSim3D"
  DeleteRegKey HKCU "${UNINST_KEY}"
SectionEnd
