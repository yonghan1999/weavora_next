Unicode true
RequestExecutionLevel user
ManifestDPIAware true
ManifestSupportedOS Win10
SetCompressor /SOLID lzma
Name "$(AppTitle)"
OutFile "..\release\WeavoraLite-${VERSION}-Windows-x64-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\WeavoraLite"
BrandingText "Weavora Lite  ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Weavora Lite"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "FileDescription" "Weavora Lite Setup"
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
!define MUI_WELCOMEPAGE_TITLE "$(WelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(WelcomeText)"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP}"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(UninstallText)"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"

LangString AppTitle ${LANG_ENGLISH} "Weavora Lite"
LangString AppTitle ${LANG_SIMPCHINESE} "织界 Lite"
LangString WelcomeTitle ${LANG_ENGLISH} "Install Weavora Lite"
LangString WelcomeTitle ${LANG_SIMPCHINESE} "安装织界 Lite"
LangString WelcomeText ${LANG_ENGLISH} "Weavora Lite installs for your Windows account. It requires Microsoft Edge WebView2.$\r$\n$\r$\nChat and voice work without admin rights. When you enable game networking, Windows asks for permission to use the Wintun adapter.$\r$\n$\r$\nBefore updating, quit Weavora Lite from the system tray."
LangString WelcomeText ${LANG_SIMPCHINESE} "织界 Lite 将安装到当前用户的应用目录。运行需要 Microsoft Edge WebView2。$\r$\n$\r$\n文字和语音功能无需管理员权限。开启游戏联机时，Windows 会请求授权，以启用 Wintun 虚拟网卡。$\r$\n$\r$\n升级前请从系统托盘退出正在运行的织界 Lite。"
LangString UninstallText ${LANG_ENGLISH} "Quit Weavora Lite from the system tray first. Uninstalling keeps sign-in data, settings and any saved chats. On a shared device clear saved chats and sign out before uninstalling."
LangString UninstallText ${LANG_SIMPCHINESE} "卸载前请从托盘退出织界 Lite。卸载会保留本机登录信息、设置和已保存的聊天记录。共用电脑请先清除聊天记录并退出登录。"
LangString NeedWindows ${LANG_ENGLISH} "Windows 10 or 11 x64 is required."
LangString NeedWindows ${LANG_SIMPCHINESE} "需要 Windows 10 或 11 x64。"
LangString QuitFirst ${LANG_ENGLISH} "Quit Weavora Lite from the system tray and try again."
LangString QuitFirst ${LANG_SIMPCHINESE} "请先从系统托盘退出织界 Lite，再重试。"

; Use the same primary LANGID as the desktop, including zh-HK and zh-TW.
!macro DisplayLanguage
  System::Call 'kernel32::GetUserDefaultUILanguage() i.r0'
  IntOp $0 $0 & 0x3ff
  ${If} $0 == 4
    StrCpy $LANGUAGE ${LANG_SIMPCHINESE}
  ${Else}
    StrCpy $LANGUAGE ${LANG_ENGLISH}
  ${EndIf}
!macroend

Function un.onInit
  !insertmacro DisplayLanguage
FunctionEnd

Function .onInit
  !insertmacro DisplayLanguage
  ${IfNot} ${AtLeastWin10}
  ${OrIfNot} ${IsNativeAMD64}
    MessageBox MB_ICONSTOP|MB_OK "$(NeedWindows)" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd

!macro RequireExit
  FindWindow $0 "WeavoraLiteWindow"
  ${If} $0 != 0
    MessageBox MB_ICONEXCLAMATION|MB_OK "$(QuitFirst)" /SD IDOK
    Abort
  ${EndIf}
!macroend

; Only trust an installation whose registered uninstaller agrees with its path.
!macro ReadRegisteredInstall
  ReadRegStr $R0 HKCU "${KEY}" "InstallLocation"
  ReadRegStr $R1 HKCU "${KEY}" "UninstallString"
  ${If} $R1 != '"$R0\Uninstall.exe"'
    StrCpy $R0 ""
  ${EndIf}
!macroend

!macro RemoveAppShortcut
  ; A player may switch Windows display languages before updating or uninstalling.
  ReadRegStr $1 HKCU "${KEY}" "DisplayName"
  ${If} $1 == "织界 Lite"
    Delete "$SMPROGRAMS\织界 Lite.lnk"
  ${ElseIf} $1 == "Weavora Lite"
    Delete "$SMPROGRAMS\Weavora Lite.lnk"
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
  File "..\release\app\QuickStart.html"
  File "..\release\app\README.md"
  File "..\release\app\CHANGELOG.md"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  !insertmacro ReadRegisteredInstall
  StrCpy $R1 '${OPEN_LINK}'
  ${If} $R0 != ""
    !insertmacro RemoveAppShortcut
    StrCpy $R1 '"$R0\${APP}" --invite "%1"'
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\$(AppTitle).lnk" "$INSTDIR\${APP}"
  WriteRegStr HKCU "${KEY}" "DisplayName" "$(AppTitle)"
  WriteRegStr HKCU "${KEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${KEY}" "DisplayIcon" "$INSTDIR\${APP}"
  WriteRegStr HKCU "${KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "${KEY}" "QuietUninstallString" '"$INSTDIR\Uninstall.exe" /S'
  WriteRegDWORD HKCU "${KEY}" "NoModify" 1
  WriteRegDWORD HKCU "${KEY}" "NoRepair" 1

  ; Move an exact match for the previous registered install, never a foreign handler.
  ReadRegStr $0 HKCU "${PROTOCOL}\shell\open\command" ""
  ReadRegStr $1 HKCU "${PROTOCOL}" ""
  ${If} $0 == ""
  ${AndIf} $1 == ""
  ${OrIf} $0 == '${OPEN_LINK}'
  ${OrIf} $0 == $R1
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
  ; An older copy may still have its own Uninstall.exe after a path change.
  !insertmacro ReadRegisteredInstall
  ${If} $R0 == "$INSTDIR"
    !insertmacro RemoveAppShortcut
    DeleteRegKey HKCU "${KEY}"
  ${EndIf}
  Delete "$INSTDIR\${APP}"
  Delete "$INSTDIR\wintun.dll"
  Delete "$INSTDIR\Wintun-LICENSE.txt"
  Delete "$INSTDIR\LICENSE"
  Delete "$INSTDIR\ThirdPartyNotices.txt"
  Delete "$INSTDIR\QuickStart.html"
  Delete "$INSTDIR\README.md"
  Delete "$INSTDIR\CHANGELOG.md"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
