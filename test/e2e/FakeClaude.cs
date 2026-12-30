// Stand-in for claude.exe in the Agent Monitor self-test. It records how it was started
// (folder + arguments) next to itself, then just waits. When started with --resume (by the
// agent's Reconnect/Resume, inside Windows Terminal) it exits after 25 s so the tab closes itself.
// `remote-control` behaves like Claude Code's always-on remote control: one conversation in a program of its own,
// and the notes about both in the fake ~/.claude. With a fail.txt next to it, it says that and ends.
using System;
using System.Diagnostics;
using System.IO;
using System.Text.RegularExpressions;
using System.Threading;

static class FakeClaude
{
    static int Main(string[] args)
    {
        string exe = Process.GetCurrentProcess().MainModule.FileName;
        string first = args.Length > 0 ? args[0] : "";
        if (first == "--version") { Console.WriteLine("9.9.9 (Claude Code)"); return 0; }
        if (Array.IndexOf(args, "--no-session-persistence") >= 0) return 1; // the question about usage and models
        if (first == "auth") { Console.WriteLine("{\"loggedIn\":true,\"authMethod\":\"claude.ai\",\"subscriptionType\":\"pro\"}"); return 0; }
        string line = DateTime.UtcNow.ToString("o") + "\t" + Process.GetCurrentProcess().Id + "\t" + Environment.CurrentDirectory + "\t" + string.Join(" ", args);
        File.AppendAllText(Path.Combine(Path.GetDirectoryName(exe), "launches.txt"), line + Environment.NewLine);
        if (first == "remote-control") return RemoteControl(exe);
        bool resumed = Array.IndexOf(args, "--resume") >= 0;
        Console.WriteLine("AGENT MONITOR SELF-TEST: fake Claude session, safe to ignore.");
        Console.WriteLine("Started with: " + string.Join(" ", args));
        if (resumed) Console.WriteLine("This tab closes by itself in 25 seconds.");
        Thread.Sleep(resumed ? 25000 : 600000);
        // A normal exit: Claude removes its own entry from ~/.claude/sessions.
        string record = Path.Combine(Path.GetDirectoryName(exe), "..", "claude-home", "sessions", Process.GetCurrentProcess().Id + ".json");
        if (File.Exists(record)) File.Delete(record);
        return 0;
    }

    static int RemoteControl(string exe)
    {
        string bin = Path.GetDirectoryName(exe), home = Path.Combine(bin, "..", "claude-home"), cwd = Environment.CurrentDirectory;
        string fail = Path.Combine(bin, "fail.txt");
        if (File.Exists(fail)) { Console.Error.WriteLine(File.ReadAllText(fail)); return 1; }
        var info = new ProcessStartInfo(exe, "--print --sdk-url https://example.invalid/cse_01SELFTEST --session-id cse_01SELFTEST --input-format stream-json --output-format stream-json");
        info.UseShellExecute = false;
        info.CreateNoWindow = true;
        var child = Process.Start(info);
        string folder = cwd.Replace("\\", "\\\\");
        long now = (long)(DateTime.UtcNow - new DateTime(1970, 1, 1)).TotalMilliseconds;
        Directory.CreateDirectory(Path.Combine(home, "sessions"));
        File.WriteAllText(Path.Combine(home, "sessions", child.Id + ".json"),
            "{\"pid\":" + child.Id + ",\"sessionId\":\"" + Guid.NewGuid() + "\",\"cwd\":\"" + folder + "\",\"startedAt\":" + now + ",\"procStart\":\"" + child.StartTime.ToFileTimeUtc()
            + "\",\"kind\":\"interactive\",\"entrypoint\":\"sdk-cli\",\"name\":\"remote-selftest\",\"status\":\"idle\",\"updatedAt\":" + now + ",\"bridgeSessionId\":\"session_01SELFTEST\"}");
        string project = Path.Combine(home, "projects", Regex.Replace(cwd, "[^a-zA-Z0-9]", "-"));
        Directory.CreateDirectory(project);
        Thread.Sleep(1500);
        File.WriteAllText(Path.Combine(project, "bridge-pointer.json"), "{\"environmentId\":\"env_01SELFTEST\",\"pid\":" + Process.GetCurrentProcess().Id + "}");
        Thread.Sleep(600000);
        return 0;
    }
}
