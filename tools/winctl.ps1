param([string]$mode = 'restore')
# 主窗口控制：restore = ShowWindow(SW_RESTORE) + SetForegroundWindow
# 测试里从最小化恢复要用它：CDP 调 winMax() 会把窗口最大化但不带到前台，
# 真实鼠标点击会落到别的窗口（比如 IDE）上，造成假失败。
# 中文标题通过 base64 环境变量传，避免 PowerShell 5 读 ANSI 脚本时的乱码。
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class IdyWin {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static string Restore(string title) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      if (sb.ToString() == title) { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    if (found == IntPtr.Zero) return "not-found";
    ShowWindow(found, 9);         // SW_RESTORE
    SetForegroundWindow(found);
    return "ok hwnd=" + found;
  }
}
"@
$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:BILIDOWN_WTITLE))
[IdyWin]::Restore($title)
