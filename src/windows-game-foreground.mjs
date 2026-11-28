import { execFile } from 'node:child_process';
import { win32 } from 'node:path';

// The launcher is a loopback service, not the foreground browser. Windows can
// refuse activation; never send synthetic input or pin a game Always on Top.
// Scope all window searches to the newly launched process and its descendants.
const script = Buffer.from(String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class ButterCodingGameWindow {
  delegate bool EnumWindow(IntPtr w, IntPtr unused);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindow callback, IntPtr unused);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr w);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr w, uint command);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr w);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr w, int command);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr w);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr w, IntPtr after, int x, int y, int width, int height, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder name, int size);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr w, int index);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr w, int prop, out int value, int size);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct ProcessEntry {
    public uint Size, Usage, Pid;
    public IntPtr Heap;
    public uint Module, Threads, Parent;
    public int Priority;
    public uint Flags;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Image;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32First(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32Next(IntPtr snapshot, ref ProcessEntry entry);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);

  static DateTime Started(uint pid) {
    try { using (var p = Process.GetProcessById((int)pid)) return p.StartTime.ToUniversalTime(); }
    catch { return DateTime.MinValue; }
  }

  static Dictionary<uint, uint> ParentMap() {
    var parents = new Dictionary<uint, uint>();
    var snapshot = CreateToolhelp32Snapshot(2, 0); // TH32CS_SNAPPROCESS
    if (snapshot == new IntPtr(-1)) return parents;
    try {
      var entry = new ProcessEntry { Size = (uint)Marshal.SizeOf(typeof(ProcessEntry)) };
      if (Process32First(snapshot, ref entry)) do { parents[entry.Pid] = entry.Parent; }
      while (Process32Next(snapshot, ref entry));
    } finally { CloseHandle(snapshot); }
    return parents;
  }

  static bool RecentDescendant(uint pid, uint root, Dictionary<uint, uint> parents,
    Dictionary<uint, DateTime> known, DateTime earliest) {
    uint cursor = pid;
    for (int depth = 0; depth < 16 && cursor != 0; ++depth) {
      DateTime recorded;
      if (known.TryGetValue(cursor, out recorded)) {
        var started = Started(pid);
        var current = pid == cursor ? started : Started(cursor);
        return (current == DateTime.MinValue || current == recorded) && started >= recorded;
      }
      if (cursor == root) {
        var started = Started(pid);
        if (started < earliest) return false;
        DateTime current = pid == root ? started : Started(root);
        // A short-lived BAT/launcher may already have exited, even though its
        // live game child still reports that parent PID. Reject a recycled PID.
        return (current == DateTime.MinValue && pid != root) || (current >= earliest && started >= current);
      }
      if (!parents.TryGetValue(cursor, out cursor)) break;
    }
    return false;
  }

  static bool MainWindow(IntPtr window) {
    if (!IsWindowVisible(window) || GetWindow(window, 4) != IntPtr.Zero) return false; // GW_OWNER
    if ((GetWindowLong(window, -20) & 0x80) != 0) return false; // WS_EX_TOOLWINDOW
    int cloaked;
    if (DwmGetWindowAttribute(window, 14, out cloaked, 4) == 0 && cloaked != 0) return false;
    var name = new StringBuilder(64);
    GetClassName(window, name, name.Capacity);
    return name.ToString() != "ConsoleWindowClass";
  }

  public static string Raise(uint root, long timeMs) {
    var earliest = new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc).AddMilliseconds(timeMs - 1500);
    var elapsed = Stopwatch.StartNew();
    var known = new Dictionary<uint, DateTime>();
    var rootStarted = Started(root);
    if (rootStarted != DateTime.MinValue && rootStarted < earliest) return "not-found";
    if (rootStarted != DateTime.MinValue) known[root] = rootStarted;
    do {
      var parents = ParentMap();
      foreach (uint pid in parents.Keys) {
        if ((known.ContainsKey(pid) || parents[pid] == root || known.ContainsKey(parents[pid])) &&
            RecentDescendant(pid, root, parents, known, earliest) && !known.ContainsKey(pid)) {
          var start = Started(pid);
          if (start >= earliest) known.Add(pid, start);
        }
      }
      IntPtr target = IntPtr.Zero;
      uint owner = 0;
      var foreground = GetForegroundWindow();
      EnumWindows(delegate(IntPtr w, IntPtr unused) {
        uint pid;
        GetWindowThreadProcessId(w, out pid);
        if (!MainWindow(w) || !RecentDescendant(pid, root, parents, known, earliest)) return true;
        if (target == IntPtr.Zero || pid == root || w == foreground) { target = w; owner = pid; }
        return w != foreground && pid != root;
      }, IntPtr.Zero);
      if (target != IntPtr.Zero) {
        uint currentOwner;
        GetWindowThreadProcessId(target, out currentOwner);
        if (currentOwner == owner && RecentDescendant(owner, root, parents, known, earliest)) {
          if (target == GetForegroundWindow()) return "foreground";
          if (IsIconic(target)) ShowWindowAsync(target, 9); // SW_RESTORE
          SetForegroundWindow(target);
          Thread.Sleep(60);
          if (target == GetForegroundWindow()) return "foreground";
          // Do not change topmost state, even temporarily. If Windows refuses
          // focus, this may still raise the game visually among normal windows.
          GetWindowThreadProcessId(target, out currentOwner);
          if (currentOwner == owner && (GetWindowLong(target, -20) & 8) == 0 &&
              SetWindowPos(target, IntPtr.Zero, 0, 0, 0, 0, 0x0213)) return "raised";
          return "unchanged";
        }
      }
      Thread.Sleep(170);
    } while (elapsed.ElapsedMilliseconds < 8500);
    return "not-found";
  }
}
'@
[ButterCodingGameWindow]::Raise([uint32]$env:BC_GAME_PID, [int64]$env:BC_GAME_LAUNCHED_MS)
`, 'utf16le').toString('base64');

export async function bringGameToFront(pid) {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0 || pid > 0xffffffff) return 'unavailable';
  const powershell = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve) => {
    execFile(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', script], {
      env: { ...process.env, BC_GAME_PID: String(pid), BC_GAME_LAUNCHED_MS: String(Date.now()) },
      windowsHide: true, timeout: 15_000, maxBuffer: 16 * 1024,
    }, (cause, output) => {
      const state = output?.trim();
      resolve(!cause && ['foreground', 'raised', 'unchanged', 'not-found'].includes(state) ? state : 'unavailable');
    });
  });
}
