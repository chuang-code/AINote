!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "安装 AINote 隔离版"
  !define MUI_WELCOMEPAGE_TEXT "程序将使用现有的独立数据目录，需要可写的 D 盘。$\r$\n$\r$\nD:\AINote-Cloud-Test\TestData\OfficialCleanup\Windows$\r$\n$\r$\n卸载程序会保留此目录中的笔记和设置。安装前请先退出正在运行的免安装版。"
  !insertmacro MUI_PAGE_WELCOME
!macroend

!macro customInit
  IfFileExists "D:\*.*" +3 0
    MessageBox MB_OK|MB_ICONSTOP "此版本需要 D 盘保存独立数据。请连接 D 盘后重新安装。" /SD IDOK
    Abort
!macroend
