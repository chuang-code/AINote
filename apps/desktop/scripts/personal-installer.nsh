!macro customWelcomePage
  !define MUI_WELCOMEPAGE_TITLE "安装 ${PRODUCT_NAME}"
  !define MUI_WELCOMEPAGE_TEXT "安装前请先退出正在运行的免安装版。$\r$\n$\r$\n安装版与免安装版共用设置。你可以在应用内选择笔记的存储目录，也可以将已有数据迁移到其他位置。$\r$\n$\r$\n卸载时将保留笔记和设置。"
  !insertmacro MUI_PAGE_WELCOME
!macroend
