Unicode true
RequestExecutionLevel user
ManifestDPIAware true
ManifestSupportedOS Win10
SetCompressor /SOLID lzma
Name "织界 Lite"
OutFile "..\release\WeavoraLite-${VERSION}-Windows-x64-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\WeavoraLite"
BrandingText "Weavora Lite  ${VERSION} Alpha"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Weavora Lite"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "织界 Lite 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Weavora Lite contributors"

!include "MUI2.nsh"
!include "WinVer.nsh"
!include "x64.nsh"
!define APP "WeavoraLite.exe"
!define KEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\WeavoraLite"
!define PROTOCOL "Software\Classes\weavora"
!define OPEN_LINK '"$INSTDIR\${APP}" --invite "%1"'
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEPAGE_TITLE "安装织界 Lite"
!define MUI_WELCOMEPAGE_TEXT "织界 Lite 将安装到当前用户的应用目录。运行需要 Microsoft Edge WebView2。$\r$\n$\r$\n文字和语音功能无需管理员权限。开启游戏联机时，Windows 会请求授权，以启用 Wintun 虚拟网卡。$\r$\n$\r$\n升级前请从系统托盘退出正在运行的织界 Lite。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP}"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "卸载前请从托盘退出织界 Lite。卸载会保留当前用户的本地身份和偏好设置。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${AtLeastWin10}
  ${OrIfNot} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP|MB_OK "需要 Windows 10 或 11 x64。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

!macro RequireExit
  FindWindow $0 "WeavoraLiteWindow"
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "请先从系统托盘退出织界 Lite，再重试。" /SD IDOK
    Abort
  ${EndIf}
!macroend

Section
  !insertmacro RequireExit
  SetRegView 64
  SetOutPath "$INSTDIR"
  File "..\release\app\${APP}"
  File "..\release\app\wintun.dll"
  File "..\release\app\Wintun-LICENSE.txt"
  File "..\release\app\LICENSE"
  File "..\release\app\ThirdPartyNotices.txt"
  File "..\release\app\README.md"
  File "..\release\app\CHANGELOG.md"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\织界 Lite.lnk" "$INSTDIR\${APP}"
  WriteRegStr HKCU "${KEY}" "DisplayName" "织界 Lite"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\${APP}"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1

  ; Keep an existing handler owned by another installation or application.
  ReadRegStr $0 HKCU "${PROTOCOL}\shell\open\command" ""
  ReadRegStr $1 HKCU "${PROTOCOL}" ""
  ${If} $0 == ""
  ${AndIf} $1 == ""
  ${OrIf} $0 == '${OPEN_LINK}'
    WriteRegStr HKCU "${PROTOCOL}" "" "URL:Weavora Lite"
    WriteRegStr HKCU "${PROTOCOL}" "URL Protocol" ""
    WriteRegStr HKCU "${PROTOCOL}\DefaultIcon" "" '"$INSTDIR\${APP}",0'
    WriteRegStr HKCU "${PROTOCOL}\shell\open\command" "" '${OPEN_LINK}'
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
SectionEnd

Section "Uninstall"
  !insertmacro RequireExit
  SetRegView 64
  SetOutPath "$TEMP"
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WeavoraLite"
  ${If} $0 == '"$INSTDIR\${APP}"'
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "WeavoraLite"
  ${EndIf}
  ReadRegStr $0 HKCU "${PROTOCOL}\shell\open\command" ""
  ${If} $0 == '${OPEN_LINK}'
    DeleteRegKey HKCU "${PROTOCOL}"
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
  ${EndIf}
  DeleteRegKey HKCU "${KEY}"
  Delete "$SMPROGRAMS\织界 Lite.lnk"
  Delete "$INSTDIR\${APP}"
  Delete "$INSTDIR\wintun.dll"
  Delete "$INSTDIR\Wintun-LICENSE.txt"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\ThirdPartyNotices.txt"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\CHANGELOG.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
