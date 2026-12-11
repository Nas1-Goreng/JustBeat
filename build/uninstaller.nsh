; Custom uninstall prompt. electron-builder inserts customUnInstall at the start
; of the uninstall section, before it removes the installed files.
; BUILD_UNINSTALLER is set for the uninstaller compilation pass only, so the
; installer build does not declare these variables (NSIS warns about unused ones).
!ifdef BUILD_UNINSTALLER
!ifndef JUSTBEAT_UNINSTALL_MESSAGE
  !define JUSTBEAT_UNINSTALL_MESSAGE "Do you want to completely delete your Just Beat data (playlists, downloaded cover art, and login sessions)?$\r$\n$\r$\nClick 'No' to keep your data for a future reinstall, or 'Yes' to delete everything."
!endif

Var /GLOBAL justBeatUninstallMessage
Var /GLOBAL justBeatDeleteData

!macro customUnInstall
  ; Automated and silent uninstalls must never block on a dialog. Keep data.
  IfSilent justBeatUninstallKeepData

  ; NSIS MessageBox cannot set its own title, so call Win32 directly.
  ; MB_YESNO (4) | MB_ICONQUESTION (0x20) | MB_DEFBUTTON2 (0x100).
  ; The message goes through a variable because it contains single quotes.
  StrCpy $justBeatUninstallMessage "${JUSTBEAT_UNINSTALL_MESSAGE}"
  System::Call 'user32::MessageBoxW(p $HWNDPARENT, w "$justBeatUninstallMessage", w "Uninstall Just Beat", i 0x124) i .r0'
  StrCpy $justBeatDeleteData $0

  ; IDYES is 6; anything else keeps the data.
  StrCmp $justBeatDeleteData "6" 0 justBeatUninstallKeepData

  RMDir /r "$APPDATA\Just Beat"
  RMDir /r "$LOCALAPPDATA\Just Beat"

  justBeatUninstallKeepData:
!macroend
!endif
