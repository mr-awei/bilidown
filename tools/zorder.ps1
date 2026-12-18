param()
# 打印所有可见窗口的 z-order（EnumWindows 就是从顶到底枚举），并列出每个窗口的子窗口
Add-Type @"
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class IdyZ {
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr p, EnumProc cb, IntPtr l);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }

  static string Desc(IntPtr h) {
    var sb = new StringBuilder(512);
    GetWindowTextW(h, sb, 512);
    var t = sb.ToString();
    var cb = new StringBuilder(256);
    GetClassNameW(h, cb, 256);
    RECT r; GetWindowRect(h, out r);
    return t + " [" + cb + "] " + h.ToString() + " " + r.L + "," + r.T + " " + (r.R - r.L) + "x" + (r.B - r.T) + (IsWindowVisible(h) ? "" : " (hidden)");
  }

  public static List<string> Dump(string filter) {
    var list = new List<string>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h)) return true;
      var sb = new StringBuilder(512);
      GetWindowTextW(h, sb, 512);
      var t = sb.ToString();
      if (t.Length == 0) return true;
      if (filter.Length > 0 && t.IndexOf(filter, StringComparison.OrdinalIgnoreCase) < 0) return true;
      list.Add("TOP  " + Desc(h));
      EnumChildWindows(h, (ch, cl) => {
        list.Add("   CHILD " + Desc(ch));
        return true;
      }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return list;
  }
}
"@
[IdyZ]::Dump($env:BILIDOWN_ZFILTER) | ForEach-Object { $_ }
