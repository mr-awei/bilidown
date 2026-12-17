param([int]$x = 0, [int]$y = 0, [string]$mode = 'move')
# 真实鼠标操作：move / click（走系统输入队列，和人手点一样）
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class IdyMouse {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, IntPtr e);
  public static void Move(int x, int y) { SetCursorPos(x, y); }
  public static void Click(int x, int y) {
    SetCursorPos(x, y);
    System.Threading.Thread.Sleep(250);
    mouse_event(0x0002, 0, 0, 0, IntPtr.Zero);
    System.Threading.Thread.Sleep(90);
    mouse_event(0x0004, 0, 0, 0, IntPtr.Zero);
  }
}
"@
if ($mode -eq 'move') { [IdyMouse]::Move($x, $y) } else { [IdyMouse]::Click($x, $y) }
