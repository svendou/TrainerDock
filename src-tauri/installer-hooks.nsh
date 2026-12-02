; Select Tauri update mode when a newer installer targets the existing NSIS installation.
!define MUI_CUSTOMFUNCTION_GUIINIT TrainerDockSelectUpgrade
Var TrainerDockDirectUpgrade

!macro NSIS_HOOK_PREFINISHPAGE
  Function TrainerDockSelectUpgrade
    ${If} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      Return
    ${EndIf}

    ReadRegStr $PreviousInstallDir SHCTX "${MANUPRODUCTKEY}" ""
    ${If} $PreviousInstallDir != "$INSTDIR"
    ${OrIfNot} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
    ${OrIfNot} ${FileExists} "$INSTDIR\uninstall.exe"
      Return
    ${EndIf}

    ReadRegStr $ExistingUninstallString SHCTX "${UNINSTKEY}" "UninstallString"
    ${If} $ExistingUninstallString != '$\"$INSTDIR\uninstall.exe$\"'
      Return
    ${EndIf}

    ReadRegStr $ExistingVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    ${If} $ExistingVersion == ""
      Return
    ${EndIf}

    nsis_tauri_utils::SemverCompare "${VERSION}" "$ExistingVersion"
    Pop $VersionCompareResult
    ${If} $VersionCompareResult != 1
      Return
    ${EndIf}

    Call FindWixInstall
    ${If} $WixSearchResult == ""
      StrCpy $TrainerDockDirectUpgrade 1
      StrCpy $UpdateMode 1
      StrCpy $PassiveMode 1
    ${EndIf}
  FunctionEnd
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Keep Tauri's confirmation before closing a running app.
  ${If} $TrainerDockDirectUpgrade = 1
    StrCpy $PassiveMode 0
  ${EndIf}
!macroend
