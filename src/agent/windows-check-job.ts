import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

const system = join(process.env.SystemRoot ?? "C:\\Windows", "System32");
const powershell = join(system, "WindowsPowerShell", "v1.0", "powershell.exe");

export function hasJobHost() {
  return process.platform === "win32" && existsSync(powershell);
}

// Windows PowerShell provides the .NET Framework bridge on Windows hosts.
// Assign the helper itself before spawning cmd so there is no window for
// children to start outside the job. Its only job handle is non-inheritable.
// Process exit closes that handle, including on an abrupt termination.
// No project text is interpolated into PowerShell or the helper source.
const jobHost = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @"
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CheckJob {
    [StructLayout(LayoutKind.Sequential)]
    struct Limits {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinWorkingSet, MaxWorkingSet;
        public uint MaxProcesses;
        public UIntPtr Affinity;
        public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct ExtendedLimits {
        public Limits Basic;
        public ulong Read, Write, Other, ReadBytes, WriteBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int info, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);

    public static int Run() {
        IntPtr job = CreateJobObject(IntPtr.Zero, null);
        ExtendedLimits limits = new ExtendedLimits();
        limits.Basic.Flags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if (job == IntPtr.Zero ||
            !SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)) ||
            !AssignProcessToJobObject(job, Process.GetCurrentProcess().Handle))
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());

        StreamReader input = new StreamReader(Console.OpenStandardInput(), Encoding.ASCII);
        Console.WriteLine("TRACE_JOB_READY");
        Console.Out.Flush();
        string path = input.ReadLine(), command = input.ReadLine();
        if (path == null || command == null) return 125;
        ManualResetEvent disconnected = new ManualResetEvent(false);
        ThreadPool.QueueUserWorkItem(delegate {
            try { input.Read(); } catch (IOException) { }
            disconnected.Set();
        });
        var options = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"));
        options.WorkingDirectory = Encoding.UTF8.GetString(Convert.FromBase64String(path));
        options.Arguments = "/d /s /c \"" + Encoding.UTF8.GetString(Convert.FromBase64String(command)) + "\"";
        options.UseShellExecute = false;
        options.CreateNoWindow = true;
        options.RedirectStandardInput = true;
        using (var shell = Process.Start(options)) {
            shell.StandardInput.Close();
            while (!shell.WaitForExit(25))
                if (disconnected.WaitOne(0)) return 125;
            return shell.ExitCode;
        }
    }
}
"@
exit [CheckJob]::Run()
`;

export function startWindowsCheck(command: string, cwd: string, env: NodeJS.ProcessEnv) {
  if (command.includes("\0")) throw Error("Invalid command.");
  const child = spawn(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", jobHost], {
    cwd: system,
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  // EOF on stdin tells the helper that Trace is gone. Wait for admission
  // before sending either argument. An interrupted startup cannot run it.
  child.stdin.on("error", () => child.stdin.destroy());
  let pending = "";
  const output = (data: Buffer) => {
    pending += data.toString("ascii");
    if (!pending.includes("\n") && pending.length < 64) return;
    child.stdout.off("data", output);
    if (pending.trim() !== "TRACE_JOB_READY") {
      child.stdin.destroy();
      return;
    }
    if (!child.stdin.destroyed)
      child.stdin.write([cwd, command].map((value) => Buffer.from(value).toString("base64") + "\n").join(""));
  };
  child.stdout.on("data", output);
  return child;
}
