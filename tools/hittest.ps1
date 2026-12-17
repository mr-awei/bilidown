param([int]$x = 0, [int]$y = 0)
# 查某个屏幕坐标上到底是哪个窗口在接收鼠标（WindowFromPoint + 根窗口标题）
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class IdyHit {
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT p);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr h, int i);
  public static string Info(int x, int y) {
    var p = new POINT { X = x, Y = y };
    var h = WindowFromPoint(p);
    var root = GetAncestor(h, 2);
    var t1 = new StringBuilder(256); GetWindowTextW(h, t1, 256);
    var c1 = new StringBuilder(256); GetClassNameW(h, c1, 256);
    var t2 = new StringBuilder(256); GetWindowTextW(root, t2, 256);
    var c2 = new StringBuilder(256); GetClassNameW(root, c2, 256);
    int ex = GetWindowLongW(root, -20);
    return "at(" + x + "," + y + ") hit=" + h + " [" + c1 + "]" + t1
      + " | root=" + root + " [" + c2 + "]" + t2
      + " visible=" + IsWindowVisible(root) + " exStyle=0x" + ex.ToString("X");
  }
}
"@
[IdyHit]::Info($x, $y)
