# AppContainer 沙箱宿主（Windows，无需管理员）。
#
# 启动时建一个无 capability 的 AppContainer profile，把任务目录 ACL 授给它的 SID；
# 可选把最小 Python 运行时的目录授予只读+执行；子进程放进 Job Object 限内存与进程数。
# 之后按行收 JSON 请求，在该容器里执行命令。输出走文件重定向（管道会 0xC0000142）。
#
# 请求：{"id":"..","op":"probe"|"run"|"shutdown","command":"..","cwd":"..","timeoutMs":120000,"outputBytes":65536}
# 响应：{"id":"..","code":0,"out":"..","err":"..","ms":12,"sid":"S-1-15-2-..."}

param(
  [Parameter(Mandatory = $true)][string]$Work,
  [string]$PythonDir = '',
  [int]$MemoryMb = 0,
  [int]$Processes = 0
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$sid = ''
$profileName = 'artex-' + ([guid]::NewGuid().ToString('N').Substring(0, 12))

$cs = @'
using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class AppC {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct STARTUPINFO {
    public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
    public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  [StructLayout(LayoutKind.Sequential)]
  public struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public int CapabilityCount; public int Reserved; }
  [StructLayout(LayoutKind.Sequential)]
  public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)]
  public struct IO_COUNTERS { public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount; }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit;
    public uint LimitFlags; public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize;
    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
  }
  [StructLayout(LayoutKind.Sequential)]
  public struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
    public IO_COUNTERS IoInfo;
    public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
    public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
  }

  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int CreateAppContainerProfile(string name, string displayName, string description, IntPtr capabilities, int count, out IntPtr sid);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int DeleteAppContainerProfile(string name);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ConvertSidToStringSidW(IntPtr sid, out IntPtr str);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool UpdateProcThreadAttribute(IntPtr list, int flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool DeleteProcThreadAttributeList(IntPtr list);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, int flags, IntPtr env, string cwd, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool GetExitCodeProcess(IntPtr h, out uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool TerminateProcess(IntPtr h, uint code);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern IntPtr CreateJobObject(IntPtr sa, string name);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr p);

  const int EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  const uint JOB_LIMIT_ACTIVE_PROCESS = 0x8;
  const uint JOB_LIMIT_PROCESS_MEMORY = 0x100;
  const uint JOB_LIMIT_KILL_ON_CLOSE = 0x2000;

  public static string SidString(IntPtr sid) {
    IntPtr p; ConvertSidToStringSidW(sid, out p);
    string s = Marshal.PtrToStringUni(p); LocalFree(p); return s;
  }

  public static int EnsureProfile(string name, out IntPtr sid, out string sidText) {
    int hr = CreateAppContainerProfile(name, name, "ARTEX sandbox", IntPtr.Zero, 0, out sid);
    if (hr != 0) {
      hr = DeriveAppContainerSidFromAppContainerName(name, out sid);
      if (hr != 0) { sidText = null; return hr; }
    }
    sidText = SidString(sid);
    return 0;
  }

  static IntPtr MakeJob(int memoryMb, int processes) {
    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    if (job == IntPtr.Zero) return IntPtr.Zero;
    var ext = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    ext.BasicLimitInformation.LimitFlags = JOB_LIMIT_KILL_ON_CLOSE;
    if (memoryMb > 0) {
      ext.BasicLimitInformation.LimitFlags |= JOB_LIMIT_PROCESS_MEMORY;
      ext.ProcessMemoryLimit = (UIntPtr)((ulong)memoryMb * 1024UL * 1024UL);
    }
    if (processes > 0) {
      ext.BasicLimitInformation.LimitFlags |= JOB_LIMIT_ACTIVE_PROCESS;
      ext.BasicLimitInformation.ActiveProcessLimit = (uint)processes;
    }
    int len = Marshal.SizeOf(ext);
    IntPtr p = Marshal.AllocHGlobal(len);
    Marshal.StructureToPtr(ext, p, false);
    bool ok = SetInformationJobObject(job, 9, p, len);
    Marshal.FreeHGlobal(p);
    if (!ok) { CloseHandle(job); return IntPtr.Zero; }
    return job;
  }

  public static int Run(IntPtr sid, string command, string cwd, string outPath, string errPath, string envPrefix, int memoryMb, int processes, int timeoutMs, int cap, out string stdout, out string stderr, out int lastError, out int exitCode) {
    stdout = ""; stderr = ""; exitCode = -1;
    string batPath = Path.Combine(Path.GetDirectoryName(outPath), ".artex-run.bat");
    string bat = "@echo off\r\ncd /d \"" + cwd + "\"\r\n" + (envPrefix == null ? "" : envPrefix) + "(\r\n" + command + "\r\n) 1> \"" + outPath + "\" 2> \"" + errPath + "\"\r\n";
    try { File.WriteAllText(batPath, bat, Encoding.Default); } catch (Exception e) { lastError = -1; stderr = e.Message; return -3; }
    string cmdline = "cmd.exe /s /c \"\"" + batPath + "\"\"";
    IntPtr size = IntPtr.Zero;
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    IntPtr list = Marshal.AllocHGlobal(size);
    if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) { lastError = Marshal.GetLastWin32Error(); return -1; }
    SECURITY_CAPABILITIES caps = new SECURITY_CAPABILITIES { AppContainerSid = sid, Capabilities = IntPtr.Zero, CapabilityCount = 0, Reserved = 0 };
    IntPtr capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(caps));
    Marshal.StructureToPtr(caps, capsPtr, false);
    UpdateProcThreadAttribute(list, 0, (IntPtr)0x00020009, capsPtr, (IntPtr)Marshal.SizeOf(caps), IntPtr.Zero, IntPtr.Zero);

    STARTUPINFOEX si = new STARTUPINFOEX();
    si.StartupInfo.cb = Marshal.SizeOf(si);
    si.lpAttributeList = list;
    PROCESS_INFORMATION pi;
    bool ok = CreateProcess(null, cmdline, IntPtr.Zero, IntPtr.Zero, false, EXTENDED_STARTUPINFO_PRESENT, IntPtr.Zero, cwd, ref si, out pi);
    lastError = ok ? 0 : Marshal.GetLastWin32Error();
    if (!ok) { DeleteProcThreadAttributeList(list); return -2; }

    IntPtr job = MakeJob(memoryMb, processes);
    if (job != IntPtr.Zero) AssignProcessToJobObject(job, pi.hProcess);

    uint wait = WaitForSingleObject(pi.hProcess, (uint)Math.Max(1000, timeoutMs));
    bool timedOut = wait == 0x102;
    if (timedOut) TerminateProcess(pi.hProcess, 124);
    uint code; GetExitCodeProcess(pi.hProcess, out code); exitCode = (int)code;
    DeleteProcThreadAttributeList(list);
    CloseHandle(pi.hProcess); CloseHandle(pi.hThread);
    if (job != IntPtr.Zero) CloseHandle(job);

    // 只读前 cap 个字符就停：不要 File.ReadAllText 把命令写出的任意大文件整份读进宿主内存（N50）。
    Func<string, string> readCapped = (path) => {
      try {
        if (!File.Exists(path)) return "";
        using (var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
        using (var sr = new StreamReader(fs, Encoding.UTF8)) {
          var buf = new char[cap];
          int n = 0;
          while (n < cap) {
            int r = sr.Read(buf, n, cap - n);
            if (r <= 0) break;
            n += r;
          }
          return new string(buf, 0, n);
        }
      } catch { return ""; }
    };
    stdout = readCapped(outPath);
    stderr = readCapped(errPath);
    try { File.Delete(outPath); } catch { }
    try { File.Delete(errPath); } catch { }
    try { File.Delete(batPath); } catch { }
    return timedOut ? 124 : exitCode;
  }
}
'@

Add-Type -TypeDefinition $cs -Language CSharp

$sidPtr = [IntPtr]::Zero
$hr = [AppC]::EnsureProfile($profileName, [ref]$sidPtr, [ref]$sid)
if ($hr -ne 0) {
  [Console]::Out.WriteLine((@{ ready = $false; error = "CreateAppContainerProfile hr=$hr" } | ConvertTo-Json -Compress))
  exit 1
}
New-Item -ItemType Directory -Force -Path $Work | Out-Null
& icacls.exe $Work /grant "*${sid}:(OI)(CI)F" /Q 2>&1 | Out-Null
if ($LASTEXITCODE -ne 0) {
  [Console]::Out.WriteLine((@{ ready = $false; error = 'icacls grant failed' } | ConvertTo-Json -Compress))
  exit 1
}

$tmp = Join-Path $Work 'tmp'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$grants = @()
if ($PythonDir -and (Test-Path (Join-Path $PythonDir 'python.exe'))) {
  & icacls.exe $PythonDir /grant "*${sid}:(OI)(CI)RX" /Q 2>&1 | Out-Null
  if ($LASTEXITCODE -eq 0) { $grants += $PythonDir }
}

$pathParts = @()
if ($PythonDir) { $pathParts += $PythonDir }
$pathParts += (Join-Path $env:SystemRoot 'System32')
$pathParts += $env:SystemRoot
$setLines = @(
  "set ""PATH=$($pathParts -join ';')""",
  "set ""TEMP=$tmp""",
  "set ""TMP=$tmp""",
  "set ""HOME=$tmp""",
  "set ""USERPROFILE=$tmp""",
  'set "PYTHONDONTWRITEBYTECODE=1"',
  'set "PYTHONNOUSERSITE=1"',
  'set "PYTHONIOENCODING=utf-8"',
  'set "PYTHONUTF8=1"'
)
$envPrefix = ($setLines -join "`r`n") + "`r`n"

$outFile = Join-Path $Work '.artex-out.txt'
$errFile = Join-Path $Work '.artex-err.txt'
[Console]::Out.WriteLine((@{ ready = $true; sid = $sid; profile = $profileName; python = [bool]$PythonDir; grants = $grants } | ConvertTo-Json -Compress))

$outText = ''; $errText = ''; $lastErr = 0; $exitCode = -1

try {
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line) { break }
    if ($line.Trim() -eq '') { continue }
    $req = $line | ConvertFrom-Json
    if ($req.op -eq 'shutdown') {
      [Console]::Out.WriteLine((@{ id = $req.id; done = $true } | ConvertTo-Json -Compress))
      break
    }
    if ($req.op -eq 'probe') {
      $code = [AppC]::Run($sidPtr, 'echo probe-ok', $Work, $outFile, $errFile, $envPrefix, $MemoryMb, $Processes, 15000, 4096, [ref]$outText, [ref]$errText, [ref]$lastErr, [ref]$exitCode)
      [Console]::Out.WriteLine((@{ id = $req.id; ok = ($code -eq 0 -and $outText -like '*probe-ok*'); code = $code } | ConvertTo-Json -Compress))
      continue
    }
    $cwd = if ($req.cwd) { [string]$req.cwd } else { $Work }
    $timeout = if ($req.timeoutMs) { [int]$req.timeoutMs } else { 120000 }
    $cap = if ($req.outputBytes) { [int]$req.outputBytes } else { 65536 }
    $memory = if ($null -ne $req.memoryMb) { [int]$req.memoryMb } else { $MemoryMb }
    $procs = if ($null -ne $req.processes) { [int]$req.processes } else { $Processes }
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $code = [AppC]::Run($sidPtr, [string]$req.command, $cwd, $outFile, $errFile, $envPrefix, $memory, $procs, $timeout, $cap, [ref]$outText, [ref]$errText, [ref]$lastErr, [ref]$exitCode)
    $sw.Stop()
    [Console]::Out.WriteLine((@{ id = $req.id; code = $code; out = $outText; err = $errText; ms = $sw.ElapsedMilliseconds; lastError = $lastErr } | ConvertTo-Json -Compress))
  }
} finally {
  foreach ($g in $grants) {
    & icacls.exe $g /remove "*${sid}" /Q 2>&1 | Out-Null
  }
  [void][AppC]::DeleteAppContainerProfile($profileName)
}

