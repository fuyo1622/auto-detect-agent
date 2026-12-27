// Stand-in for Tailscale's two programs. As tailscale.exe it prints what the real command line program prints; as
// tailscale-ipn.exe (its app) it starts the "service". Files in the folder `state` next to it say how things are:
// daemon-down, logged-out, approval, stopped, https-off, serving (holds the address it forwards to), slow.
using System;
using System.IO;
using System.Threading;

static class Fake {
  static string dir;
  static string F(string n) { return Path.Combine(dir, n); }
  static bool Has(string n) { return File.Exists(F(n)); }

  static int Main(string[] a) {
    string exe = System.Reflection.Assembly.GetExecutingAssembly().Location;
    dir = Path.Combine(Path.GetDirectoryName(exe), "state");
    if (Path.GetFileName(exe).ToLowerInvariant() == "tailscale-ipn.exe") {
      File.AppendAllText(F("opened.txt"), "opened\n");
      if (Has("slow")) Thread.Sleep(2500);
      if (!Has("broken")) File.Delete(F("daemon-down"));
      return 0;
    }
    string args = string.Join(" ", a);
    File.AppendAllText(F("calls.txt"), args + "\n");
    if (Has("daemon-down")) { Console.Error.WriteLine("failed to connect to local tailscaled; it doesn't appear to be running"); return 1; }
    string state = Has("logged-out") ? "NeedsLogin" : Has("approval") ? "NeedsMachineAuth" : Has("stopped") ? "Stopped" : "Running";
    if (args == "status --json") {
      Console.WriteLine("{\n  \"Version\": \"1.88.1-t\",\n  \"BackendState\": \"" + state + "\",\n  \"Self\": {\n    \"DNSName\": \"my-pc.tail1234.ts.net.\"\n  }\n}");
      return 0;
    }
    if (args == "up") { File.Delete(F("stopped")); return 0; }
    if (args == "serve status --json") {
      if (!Has("serving")) { Console.WriteLine("{}"); return 0; }
      Console.WriteLine("{\n  \"TCP\": {\n    \"443\": {\n      \"HTTPS\": true\n    }\n  },\n  \"Web\": {\n    \"my-pc.tail1234.ts.net:443\": {\n      \"Handlers\": {\n        \"/\": {\n          \"Proxy\": \"" + File.ReadAllText(F("serving")) + "\"\n        }\n      }\n    }\n  }\n}");
      return 0;
    }
    if (a.Length > 0 && a[0] == "serve") {
      if (Has("https-off")) { Console.Error.WriteLine("Serve is not enabled on your tailnet.\nTo enable, visit:\n\n         https://login.tailscale.com/f/serve?node=nXXXX"); return 1; }
      File.WriteAllText(F("serving"), a[a.Length - 1]);
      Console.WriteLine("Available within your tailnet:\n\nhttps://my-pc.tail1234.ts.net/\n|-- proxy " + a[a.Length - 1] + "\n\nServe started and running in the background.");
      return 0;
    }
    return 2;
  }
}
