!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\com.axstarter.workspace"
  DeleteRegKey HKCU "Software\Classes\CLSID\{7A8ED083-BA4B-42C7-854E-D9B69E358506}"
  Delete "$LOCALAPPDATA\AX Workspace\notification.png"
!macroend
