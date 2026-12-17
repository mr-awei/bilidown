'use strict';

// 可修复运行组件清单。下载包必须固定版本 + SHA256，镜像只负责传输，不能替代校验。
const MPV_VERSION = 'v0.42.0';
const MPV_URL = `https://github.com/mpv-player/mpv/releases/download/${MPV_VERSION}/mpv-${MPV_VERSION}-x86_64-w64-mingw32-full.zip`;

module.exports = {
  components: [
    {
      id: 'mpv',
      name: 'mpv 播放内核',
      file: 'mpv.exe',
      // 低于该体积基本可判定为下载残缺/占位文件。
      minSize: 50 * 1024 * 1024,
      // 仓库内当前随包构建版本 + 官方 v0.42.0 修复包解压后的 mpv.exe。
      sha256: [
        '0f0121ba863b6628cdb3a14ec36aca72174a1161d32cfe4ed6e8cc33d584a108',
        'dd3e3adb8987bf88fc26d5f7d9cf9b5b096980f86b63698c3b1e2f34c654fe3b',
      ],
      resourceDir: 'mpv',
      devDir: ['vendor', 'mpv'],
      archive: {
        format: 'zip',
        member: 'mpv.exe',
        // Scoop Extras 与 GitHub Release 同一官方包的 SHA256。
        sha256: 'c7d4ff6a67dd33659f71d81efa56335fea2213c7522fd67235f3abf0d9ea1dbd',
        urls: [
          `https://gh-proxy.com/${MPV_URL}`,
          `https://ghfast.top/${MPV_URL}`,
          MPV_URL,
        ],
      },
      versionArgs: ['--version'],
    },
  ],
};
