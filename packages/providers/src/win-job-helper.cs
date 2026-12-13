using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class AssayJobHelper
{
    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
    {
        public long PerProcessUserTimeLimit;
        public long PerJobUserTimeLimit;
        public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize;
        public UIntPtr MaximumWorkingSetSize;
        public uint ActiveProcessLimit;
        public UIntPtr Affinity;
        public uint PriorityClass;
        public uint SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct IO_COUNTERS
    {
        public ulong ReadOperationCount;
        public ulong WriteOperationCount;
        public ulong OtherOperationCount;
        public ulong ReadTransferCount;
        public ulong WriteTransferCount;
        public ulong OtherTransferCount;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
    {
        public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
        public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit;
        public UIntPtr JobMemoryLimit;
        public UIntPtr PeakProcessMemoryUsed;
        public UIntPtr PeakJobMemoryUsed;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenJobObject(uint desiredAccess, bool inheritHandle, string lpName);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr hJob, int infoClass, IntPtr info, uint length);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool TerminateJobObject(IntPtr hJob, uint exitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr handle);

    private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
    private const int JobObjectExtendedLimitInformation = 9;
    private const uint JOB_OBJECT_TERMINATE_AND_QUERY = 0x0000000C;

    private static IntPtr Job = IntPtr.Zero;

    private static IntPtr CreateJob(string jobName)
    {
        IntPtr job = CreateJobObject(IntPtr.Zero, jobName);
        if (job == IntPtr.Zero)
        {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "CreateJobObject");
        }
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
        IntPtr pointer = Marshal.AllocHGlobal(length);
        try
        {
            Marshal.StructureToPtr(info, pointer, false);
            if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, pointer, (uint)length))
            {
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "SetInformationJobObject");
            }
        }
        finally
        {
            Marshal.FreeHGlobal(pointer);
        }
        if (!AssignProcessToJobObject(job, GetCurrentProcess()))
        {
            throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "AssignProcessToJobObject");
        }
        return job;
    }

    private static string ReadBase64Line(StreamReader reader)
    {
        string line = reader.ReadLine();
        if (line == null) throw new InvalidOperationException("unexpected end of stdin spec");
        return Encoding.UTF8.GetString(Convert.FromBase64String(line));
    }

    private static int TerminateNamedJob(string name)
    {
        IntPtr job = OpenJobObject(JOB_OBJECT_TERMINATE_AND_QUERY, false, name);
        if (job == IntPtr.Zero) return 71;
        try
        {
            // Repeat briefly so processes spawned while the first termination is
            // in flight are also caught.
            for (int attempt = 0; attempt < 5; attempt++)
            {
                TerminateJobObject(job, 1);
                Thread.Sleep(100);
            }
            return 0;
        }
        finally
        {
            CloseHandle(job);
        }
    }

    public static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--terminate")
        {
            return TerminateNamedJob(args[1]);
        }

        try
        {
            if (args.Length != 2 || args[0] != "--job")
            {
                Console.Error.WriteLine("assay-job-helper: expected --job <name> or --terminate <name>");
                return 70;
            }
            Job = CreateJob(args[1]);

            StreamReader control = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
            string command = ReadBase64Line(control);
            int count = int.Parse(ReadBase64Line(control));
            string[] commandArgs = new string[count];
            for (int i = 0; i < count; i++) commandArgs[i] = ReadBase64Line(control);

            ProcessStartInfo info = new ProcessStartInfo();
            info.FileName = command;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            info.Arguments = BuildArguments(commandArgs);

            Process child = new Process();
            child.StartInfo = info;
            child.Start();
            child.StandardInput.Close();

            // Nested jobs: a child of the helper does not inherit the helper's
            // job when the helper is already in an outer job. Assign it explicitly
            // so the test process and its descendants are contained.
            if (!AssignProcessToJobObject(Job, child.Handle))
            {
                if (!child.HasExited)
                {
                    int error = Marshal.GetLastWin32Error();
                    Console.Error.WriteLine("assay-job-helper: failed to assign child to job: " + error);
                    try { child.Kill(); } catch { }
                    return 70;
                }
            }

            Thread outThread = new Thread(delegate()
            {
                try { child.StandardOutput.BaseStream.CopyTo(Console.OpenStandardOutput()); } catch { }
            });
            Thread errThread = new Thread(delegate()
            {
                try { child.StandardError.BaseStream.CopyTo(Console.OpenStandardError()); } catch { }
            });
            outThread.IsBackground = true;
            errThread.IsBackground = true;
            outThread.Start();
            errThread.Start();

            Thread killThread = new Thread(delegate()
            {
                try
                {
                    string line;
                    while ((line = control.ReadLine()) != null)
                    {
                        if (line.Trim().Equals("KILL", StringComparison.OrdinalIgnoreCase))
                        {
                            TerminateJobObject(Job, 1);
                            return;
                        }
                    }
                }
                catch { }
            });
            killThread.IsBackground = true;
            killThread.Start();

            child.WaitForExit();
            int exitCode = child.ExitCode;
            outThread.Join(2000);
            errThread.Join(2000);
            Console.Out.Flush();
            Console.Error.Flush();
            return exitCode;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine("assay-job-helper: " + error);
            Console.Error.Flush();
            return 70;
        }
    }

    private static string BuildArguments(string[] args)
    {
        StringBuilder builder = new StringBuilder();
        for (int i = 0; i < args.Length; i++)
        {
            if (i > 0) builder.Append(' ');
            builder.Append(Quote(args[i]));
        }
        return builder.ToString();
    }

    private static string Quote(string arg)
    {
        if (arg.Length == 0) return "\"\"";
        bool needsQuotes = false;
        foreach (char c in arg)
        {
            if (c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '"')
            {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;

        StringBuilder builder = new StringBuilder("\"");
        int backslashes = 0;
        foreach (char c in arg)
        {
            if (c == '\\')
            {
                backslashes++;
            }
            else if (c == '"')
            {
                builder.Append('\\', backslashes * 2 + 1);
                builder.Append('"');
                backslashes = 0;
            }
            else
            {
                builder.Append('\\', backslashes);
                builder.Append(c);
                backslashes = 0;
            }
        }
        builder.Append('\\', backslashes * 2);
        builder.Append('"');
        return builder.ToString();
    }
}