// Trusted Windows broker: only the child receives image bytes. No network capability,
// no UserData ACL, no inherited environment secrets and no unsandboxed fallback.
using System;
using System.IO;
using System.Text;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading;

internal static class ImageSandbox
{
    // Win32 constants: process creation, handle inheritance, AppContainer and job resource limits.
    private const uint ExtendedStartup = 0x80000, Suspended = 4, NoWindow = 0x8000000, UnicodeEnvironment = 0x400;
    private const uint UseStdHandles = 0x100, DuplicateSameAccess = 2, WaitInfinite = 0xffffffff;
    private const uint JobKillOnClose = 0x2000, JobProcessMemory = 0x100, JobActiveProcess = 8, JobProcessTime = 2;
    private const long CpuTicks = 40L * 10000000L, MemoryBytes = 1536L * 1024L * 1024L;
    // Structure fields preserve the native ABI; names identify each handle, limit, or reserved Win32 field.
    [StructLayout(LayoutKind.Sequential)] private struct SecurityCapabilities { public IntPtr Sid, Capabilities; public uint Count, Reserved; }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] private struct StartupInfo {
        public int Size; public string Reserved, Desktop, Title; public uint X, Y, Width, Height, XChars, YChars, Fill, Flags;
        public short Show, ReservedBytes; public IntPtr ReservedData, Input, Output, Error;
    }
    [StructLayout(LayoutKind.Sequential)] private struct StartupInfoEx { public StartupInfo Startup; public IntPtr Attributes; }
    [StructLayout(LayoutKind.Sequential)] private struct ProcessInfo { public IntPtr Process, Thread; public uint ProcessId, ThreadId; }
    [StructLayout(LayoutKind.Sequential)] private struct BasicLimit {
        public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses; public UIntPtr Affinity; public uint Priority, Scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] private struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
    [StructLayout(LayoutKind.Sequential)] private struct ExtendedLimit {
        public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    // P/Invoke parameters map directly to documented Windows SDK functions; buffers are broker-owned.
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] private static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
    [DllImport("userenv.dll", CharSet = CharSet.Unicode)] private static extern int CreateAppContainerProfile(string name, string display, string description, IntPtr capabilities, uint count, out IntPtr sid);
    [DllImport("advapi32.dll")] private static extern IntPtr FreeSid(IntPtr sid);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
    [DllImport("kernel32.dll")] private static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CreateProcess(string application, StringBuilder command, IntPtr processSecurity, IntPtr threadSecurity, bool inherit, uint flags, IntPtr environment, string directory, ref StartupInfoEx startup, out ProcessInfo process);
    [DllImport("kernel32.dll")] private static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll")] private static extern IntPtr GetStdHandle(int handle);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimit value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] private static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll")] private static extern bool GetExitCodeProcess(IntPtr process, out uint code);
    [DllImport("kernel32.dll")] private static extern bool TerminateProcess(IntPtr process, uint code);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(IntPtr handle);

    // condition is a required native success result; only numeric OS diagnostics leave this broker.
    private static void Check(bool condition) { if (!condition) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error()); }

    // args contains exactly the dedicated read-only runtime directory, never any remotely chosen command.
    private static int Main(string[] args)
    {
        IntPtr sid = IntPtr.Zero, attributes = IntPtr.Zero, capabilities = IntPtr.Zero, handles = IntPtr.Zero, environment = IntPtr.Zero, job = IntPtr.Zero;
        // Owned native allocations/handles are closed on all success, failure and broker termination paths.
        IntPtr[] inherited = new IntPtr[3];
        ProcessInfo child = new ProcessInfo(); // Child stays suspended until the job limits are active.
        string stage = "bundle"; // Local fixed broker phase for safe numeric diagnostics.
        bool initialized = false; // Attribute-list cleanup is legal only after successful initialization.
        Mutex startupGate = null; // Shared only by this Windows user's local decoder brokers.
        bool ownsGate = false; // Release only a successfully acquired (or abandoned) mutex.
        try {
            if (args.Length != 1) return 120;
            string directory = Path.GetFullPath(args[0]); // Fixed bundle root selected by the trusted JS adapter.
            string executable = Path.Combine(directory, "node.exe"), entry = Path.Combine(directory, "src", "core", "image-entry.mjs"); // Only these two fixed files can execute.
            if (!File.Exists(executable) || !File.Exists(entry)) {
                Console.Error.WriteLine("SANDBOX_OS:bundle:2"); // Fixed runtime entry or executable is unavailable.
                return 120;
            }
            stage = "runtime-path";
            for (DirectoryInfo parent = new DirectoryInfo(directory); parent != null; parent = parent.Parent)
                if ((parent.Attributes & FileAttributes.ReparsePoint) != 0) {
                    Console.Error.WriteLine("SANDBOX_OS:runtime-path:0"); // An application policy rejection has no native error number.
                    return 120;
                }
            stage = "profile-lock";
            // Profile creation and process startup use the same OS package across independent cores.
            // Serialize this short setup; decoding itself remains parallel under the existing Job limits.
            startupGate = new Mutex(false, @"Local\OpenKeg.ImageDecoder.Start." + WindowsIdentity.GetCurrent().User.Value);
            try { ownsGate = startupGate.WaitOne(TimeSpan.FromSeconds(10)); }
            catch (AbandonedMutexException) { ownsGate = true; }
            if (!ownsGate) {
                Console.Error.WriteLine("SANDBOX_OS:profile-lock:258"); // WAIT_TIMEOUT for the bounded startup gate.
                return 121;
            }
            stage = "profile";
            int profileResult = CreateAppContainerProfile("OpenKeg.ImageDecoder.v1", "OpenKeg image decoder", "Isolated image decoder", IntPtr.Zero, 0, out sid); // OS security profile contains no room data; created once per Windows user.
            const int AlreadyExists = unchecked((int)0x800700b7); // HRESULT_FROM_WIN32(ERROR_ALREADY_EXISTS).
            if (profileResult == AlreadyExists)
                Marshal.ThrowExceptionForHR(DeriveAppContainerSidFromAppContainerName("OpenKeg.ImageDecoder.v1", out sid));
            else Marshal.ThrowExceptionForHR(profileResult);
            SecurityIdentifier identity = new SecurityIdentifier(sid); // Stable package SID grants reads only to the decoder bundle.
            stage = "runtime-acl";
            DirectorySecurity acl = Directory.GetAccessControl(directory, AccessControlSections.Access); // Read only the access rules needed to grant the dedicated runtime.
            bool granted = false; // Avoid rewriting inherited ACLs while other decoders execute from the same immutable bundle.
            foreach (FileSystemAccessRule rule in acl.GetAccessRules(true, false, typeof(SecurityIdentifier))) {
                // rule must explicitly cover this SID, both file/directory inheritance and the exact required read/execute rights.
                if (rule.IdentityReference.Equals(identity) && rule.AccessControlType == AccessControlType.Allow &&
                    (rule.FileSystemRights & FileSystemRights.ReadAndExecute) == FileSystemRights.ReadAndExecute &&
                    rule.PropagationFlags == PropagationFlags.None &&
                    (rule.InheritanceFlags & (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit)) == (InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit)) granted = true;
            }
            if (!granted) {
                acl.SetAccessRule(new FileSystemAccessRule(identity, FileSystemRights.ReadAndExecute, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
                Directory.SetAccessControl(directory, acl);
            }
            stage = "attributes";
            IntPtr attributeSize = IntPtr.Zero; // OS-reported allocation for two extended process attributes.
            InitializeProcThreadAttributeList(IntPtr.Zero, 2, 0, ref attributeSize);
            attributes = Marshal.AllocHGlobal(attributeSize);
            Check(InitializeProcThreadAttributeList(attributes, 2, 0, ref attributeSize));
            initialized = true;
            SecurityCapabilities security = new SecurityCapabilities { Sid = sid }; // Zero capabilities means no Internet or private-network capability.
            capabilities = Marshal.AllocHGlobal(Marshal.SizeOf(security));
            Marshal.StructureToPtr(security, capabilities, false);
            stage = "capabilities";
            Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20009), capabilities, new IntPtr(Marshal.SizeOf(security)), IntPtr.Zero, IntPtr.Zero));
            stage = "handles";
            handles = Marshal.AllocHGlobal(IntPtr.Size * inherited.Length);
            for (int index = 0; index < inherited.Length; index++) {
                // index selects stdin/stdout/stderr only; no room socket, file descriptor or core IPC is inherited.
                Check(DuplicateHandle(GetCurrentProcess(), GetStdHandle(-10 - index), GetCurrentProcess(), out inherited[index], 0, true, DuplicateSameAccess));
                Marshal.WriteIntPtr(handles, index * IntPtr.Size, inherited[index]);
            }
            Check(UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * inherited.Length), IntPtr.Zero, IntPtr.Zero));
            stage = "job-limits";
            job = CreateJobObject(IntPtr.Zero, null);
            Check(job != IntPtr.Zero);
            ExtendedLimit limits = new ExtendedLimit(); // Hard process memory, CPU-time and process-count limits, with tree termination on broker exit.
            limits.Basic.Flags = JobKillOnClose | JobProcessMemory | JobActiveProcess | JobProcessTime;
            limits.Basic.ActiveProcesses = 1;
            limits.Basic.ProcessTime = CpuTicks;
            limits.ProcessMemory = new UIntPtr((ulong)MemoryBytes);
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(limits)));
            StartupInfoEx startup = new StartupInfoEx(); // No desktop/window access is requested.
            startup.Startup.Size = Marshal.SizeOf(startup);
            startup.Startup.Flags = UseStdHandles;
            startup.Startup.Input = inherited[0]; startup.Startup.Output = inherited[1]; startup.Startup.Error = inherited[2];
            startup.Attributes = attributes;
            string systemRoot = Environment.GetFolderPath(Environment.SpecialFolder.Windows); // OS path only, never inherited user secrets/NODE_OPTIONS.
            string profile = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Packages", "OpenKeg.ImageDecoder.v1", "AC"); // OS-managed sandbox storage, not room storage.
            environment = Marshal.StringToHGlobalUni("APPDATA=" + profile + "\0LOCALAPPDATA=" + profile + "\0SystemRoot=" + systemRoot + "\0TEMP=" + profile + "\0TMP=" + profile + "\0USERPROFILE=" + Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) + "\0WINDIR=" + systemRoot + "\0\0");
            StringBuilder command = new StringBuilder("\"" + executable + "\" --max-old-space-size=128 --disable-proto=throw --preserve-symlinks --preserve-symlinks-main \"" + entry + "\""); // No shell and no user arguments.
            stage = "create";
            Check(CreateProcess(executable, command, IntPtr.Zero, IntPtr.Zero, true, ExtendedStartup | Suspended | NoWindow | UnicodeEnvironment, environment, directory, ref startup, out child));
            stage = "assign";
            Check(AssignProcessToJobObject(job, child.Process));
            stage = "resume";
            Check(ResumeThread(child.Thread) != uint.MaxValue);
            startupGate.ReleaseMutex();
            ownsGate = false;
            stage = "wait";
            Check(WaitForSingleObject(child.Process, WaitInfinite) == 0); // WAIT_OBJECT_0 is the expected exit signal.
            uint exitCode; // Decoder exit status is the only process result exposed by the broker.
            Check(GetExitCodeProcess(child.Process, out exitCode));
            return (int)exitCode;
        } catch (System.ComponentModel.Win32Exception failure) {
            Console.Error.WriteLine("SANDBOX_OS:" + stage + ":" + failure.NativeErrorCode); return 121; // Numeric local diagnostic, never paths/content.
        } catch (Exception failure) {
            // Managed ACL/profile failures still expose a numeric HRESULT, never paths or exception text.
            Console.Error.WriteLine("SANDBOX_OS:" + stage + ":" + unchecked((uint)Marshal.GetHRForException(failure))); return 122;
        }
        finally {
            if (ownsGate) startupGate.ReleaseMutex();
            if (startupGate != null) startupGate.Dispose();
            if (child.Process != IntPtr.Zero) { TerminateProcess(child.Process, 123); CloseHandle(child.Process); }
            if (child.Thread != IntPtr.Zero) CloseHandle(child.Thread);
            if (job != IntPtr.Zero) CloseHandle(job);
            foreach (IntPtr handle in inherited) if (handle != IntPtr.Zero) CloseHandle(handle); // handle is one duplicated stdio pipe.
            if (initialized) DeleteProcThreadAttributeList(attributes);
            foreach (IntPtr allocation in new IntPtr[] { attributes, capabilities, handles, environment })
                if (allocation != IntPtr.Zero) Marshal.FreeHGlobal(allocation); // allocation is an owned native buffer.
            if (sid != IntPtr.Zero) FreeSid(sid);
        }
    }
}
