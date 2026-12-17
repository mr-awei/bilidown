# mpv 运行时

`mpv.exe` 体积超过 Git 平台单文件限制，不纳入版本库。

本地开发或打包前，请将 Windows x64 版 `mpv.exe` 放到本目录；`fonts.conf` 继续由仓库管理。electron-builder 会在文件存在时把这两个文件作为额外资源打入安装包。
