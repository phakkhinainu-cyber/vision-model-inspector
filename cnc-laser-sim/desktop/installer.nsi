; Windows installer for G-code Sim 3D (classic + Studio). Built on Linux with makensis.
; Installs per user (no administrator rights needed).
Unicode true
!include "MUI2.nsh"

!define NAME "G-code Sim 3D"
!ifndef VERSION
  !define VERSION "1.6.1"
!endif
!define EXE "G-code Sim 3D.exe"
!define UNINST_KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\GcodeSim3D"

Name "${NAME}"
OutFile "${OUTFILE}"
InstallDir "$LOCALAPPDATA\Programs\G-code Sim 3D"
InstallDirRegKey HKCU "Software\GcodeSim3D" "InstallDir"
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
!define MUI_ABORTWARNING
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "เปิด G-code Sim 3D"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_COMPONENTS
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "Thai"
!insertmacro MUI_LANGUAGE "English"

Section "G-code Sim 3D (จำเป็น)" SecMain
  SectionIn RO
  ; close a running copy so its files can be replaced
  nsExec::Exec 'taskkill /F /IM "${EXE}"'
  SetOutPath "$INSTDIR"
  File /r "${SRCDIR}\*.*"
  WriteRegStr HKCU "Software\GcodeSim3D" "InstallDir" "$INSTDIR"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  ; Start menu: both looks
  CreateDirectory "$SMPROGRAMS\G-code Sim 3D"
  CreateShortCut "$SMPROGRAMS\G-code Sim 3D\G-code Sim 3D.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\icon-classic.ico"
  CreateShortCut "$SMPROGRAMS\G-code Sim 3D\G-code Sim Studio.lnk" "$INSTDIR\${EXE}" "--studio" "$INSTDIR\icon-studio.ico"
  CreateShortCut "$SMPROGRAMS\G-code Sim 3D\ถอนการติดตั้ง.lnk" "$INSTDIR\Uninstall.exe"
  ; Add/Remove Programs entry
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayName" "${NAME}"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST_KEY}" "Publisher" "G-code Sim"
  WriteRegStr HKCU "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\icon-classic.ico"
  WriteRegStr HKCU "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "ไอคอนบนเดสก์ท็อป: G-code Sim 3D" SecDeskClassic
  CreateShortCut "$DESKTOP\G-code Sim 3D.lnk" "$INSTDIR\${EXE}" "" "$INSTDIR\icon-classic.ico"
SectionEnd

Section "ไอคอนบนเดสก์ท็อป: G-code Sim Studio" SecDeskStudio
  CreateShortCut "$DESKTOP\G-code Sim Studio.lnk" "$INSTDIR\${EXE}" "--studio" "$INSTDIR\icon-studio.ico"
SectionEnd

Section "Uninstall"
  nsExec::Exec 'taskkill /F /IM "${EXE}"'
  Delete "$DESKTOP\G-code Sim 3D.lnk"
  Delete "$DESKTOP\G-code Sim Studio.lnk"
  RMDir /r "$SMPROGRAMS\G-code Sim 3D"
  RMDir /r "$INSTDIR"
  DeleteRegKey HKCU "${UNINST_KEY}"
  DeleteRegKey HKCU "Software\GcodeSim3D"
SectionEnd
