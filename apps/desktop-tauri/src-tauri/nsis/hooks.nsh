; Nous NSIS installer hooks (Tauri v2)
; Ensures upgrades from legacy v0.6.0 (`nous-desktop.exe`) to v0.7.x+ (`Nous.exe`)
; terminate and remove the old binary before installation so it cannot hold the
; WebView2 `EBWebView` data-directory lock.

!macro NSIS_HOOK_PREINSTALL
  nsExec::ExecToLog '"$SYSDIR\taskkill.exe" /F /IM nous-desktop.exe /T'
  Pop $0
  Sleep 300
  Delete "$INSTDIR\nous-desktop.exe"
  ClearErrors
!macroend

!macro NSIS_HOOK_POSTINSTALL
  WriteRegStr HKCU "Software\Classes\nous" "" "URL:Nous Protocol"
  WriteRegStr HKCU "Software\Classes\nous" "URL Protocol" ""
  WriteRegStr HKCU "Software\Classes\nous\DefaultIcon" "" "$INSTDIR\Nous.exe,0"
  WriteRegStr HKCU "Software\Classes\nous\shell\open\command" "" '"$INSTDIR\Nous.exe" "%1"'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\nous"
!macroend
