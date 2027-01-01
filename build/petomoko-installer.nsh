!ifndef BUILD_UNINSTALLER
  !include nsDialogs.nsh
  ManifestDPIAware true

  Page custom PetomokoWelcomeCreate

  ; Define the callback after electron-builder registers its NSIS plug-ins.
  !macro customHeader
    !insertmacro MUI_PAGE_FUNCTION_FULLWINDOW
    Function PetomokoWelcomeCreate
      ${If} ${isUpdated}
        Abort
      ${EndIf}

      nsDialogs::Create 1044
      Pop $0
      ${If} $0 == error
        Abort
      ${EndIf}
      SetCtlColors $0 "" "F0EBFA"

      InitPluginsDir
      File /oname=$PLUGINSDIR\petomoko-installer.bmp "${BUILD_RESOURCES_DIR}\petomoko-installer.bmp"

      ${NSD_CreateBitmap} 0 0 100% 100% ""
      Pop $1
      ; Fit the 2:1 artwork into the native page at the current DPI.
      System::Call 'user32::GetClientRect(p r0,@r2)'
      System::Call '*$2(i,i,i.r3,i.r4)'
      IntOp $5 $4 * 2
      ${If} $5 > $3
        StrCpy $5 $3
      ${EndIf}
      IntOp $6 $5 / 2
      IntOp $5 $6 * 2
      IntOp $7 $3 - $5
      IntOp $7 $7 / 2
      IntOp $8 $4 - $6
      IntOp $8 $8 / 2
      System::Call 'user32::MoveWindow(p r1,i r7,i r8,i r5,i r6,i 1)'
      ${NSD_SetStretchedImage} $1 "$PLUGINSDIR\petomoko-installer.bmp" $2

      GetDlgItem $0 $HWNDPARENT 1
      SendMessage $0 ${WM_SETTEXT} 0 "STR:$(^InstallBtn)"
      Call muiPageLoadFullWindow
      nsDialogs::Show
      Call muiPageUnloadFullWindow

      ${NSD_FreeBitmap} $2
    FunctionEnd
  !macroend
!endif
