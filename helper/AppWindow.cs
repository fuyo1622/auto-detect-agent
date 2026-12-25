// The window of Agent Monitor: a normal Windows program that shows the app's own page (WebView2, the web view that is
// part of Windows 11), so no browser is opened. Closing it leaves Agent Monitor running next to the clock.
//
//   AgentMonitorApp.exe [--config <window.json>] [--page #pc]   show the window (a second start brings it to the front)
//   AgentMonitorApp.exe [--config <window.json>] --close        close it, and wait until it is gone
//
// window.json is written by the agent: { "url": "http://127.0.0.1:7421", "data": "<folder>", "agent": "<exe or empty>" }.
// Without --config it is read from this program's folder, so a shortcut or a pinned taskbar icon needs no arguments.
//
// Built with the C# 5 compiler that ships with .NET Framework (no newer syntax on purpose).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Agent Monitor")]
[assembly: AssemblyProduct("Agent Monitor")]
[assembly: AssemblyCompany("Agent Monitor")]

/// <summary>The few texts the window writes itself, before there is a page or when there is none.</summary>
static class Texts
{
    // The language of Windows, until the page says which one it uses.
    public static bool Chinese = CultureInfo.CurrentUICulture.Name.StartsWith("zh", StringComparison.OrdinalIgnoreCase);

    static readonly Dictionary<string, string> ZhTW = new Dictionary<string, string>
    {
        { "Starting Agent Monitor…", "正在啟動 Agent Monitor…" },
        { "Agent Monitor is not running and could not be started.", "Agent Monitor 沒有執行，也無法啟動。" },
        { "Try again", "再試一次" },
        { "The window could not be set up: {0}\n\nAgent Monitor opens in your browser instead.", "無法建立視窗：{0}\n\nAgent Monitor 會改在瀏覽器中開啟。" },
        { "Agent Monitor is not set up correctly ({0}). Install it again.", "Agent Monitor 的設定不正確（{0}）。請重新安裝。" },
    };

    public static string Say(string english, string value = "")
    {
        return (Chinese ? ZhTW[english] : english).Replace("{0}", value);
    }
}

sealed class Settings
{
    public string Url;
    public string Data;
    public string Agent;
    string file;

    public static Settings Load(string file)
    {
        var s = new Settings { file = file };
        s.Read();
        return s;
    }

    /// <summary>Reads the file again: the agent may have been set up with another port in the meantime.</summary>
    public void Read()
    {
        var v = new JavaScriptSerializer().Deserialize<Dictionary<string, string>>(File.ReadAllText(file, Encoding.UTF8));
        string url;
        string data;
        string agent;
        v.TryGetValue("url", out url);
        v.TryGetValue("data", out data);
        v.TryGetValue("agent", out agent);
        // Only this PC's own Agent Monitor is ever shown in here.
        if (url == null || !Regex.IsMatch(url, @"^http://127\.0\.0\.1:\d{1,5}$")) throw new InvalidDataException("window.json has no valid address");
        if (string.IsNullOrEmpty(data) || !Path.IsPathRooted(data)) throw new InvalidDataException("window.json has no data folder");
        Url = url;
        Data = data;
        Agent = agent ?? "";
    }

    public int Port { get { return new Uri(Url).Port; } }

    /// <summary>One window per user and data folder, so a test copy does not get in the way of the installed one.</summary>
    public string Id
    {
        get
        {
            var text = WindowsIdentity.GetCurrent().User.Value + "|" + Path.GetFullPath(Data).ToLowerInvariant();
            using (var sha = SHA256.Create()) return BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(text)), 0, 12).Replace("-", "");
        }
    }
}

static class Program
{
    [DllImport("user32.dll")]
    static extern bool AllowSetForegroundWindow(int pid);
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();

    /// <summary>A page inside the app, like "#pc" or "#c=…". Anything else is ignored.</summary>
    public static string CleanPage(string s)
    {
        return s != null && Regex.IsMatch(s, @"^#[\w=&.\-]{1,200}$") ? s : "";
    }

    [STAThread]
    static int Main(string[] args)
    {
        string config = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "window.json");
        string page = "";
        bool close = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (args[i] == "--config" && i + 1 < args.Length) config = args[++i];
            else if (args[i] == "--page" && i + 1 < args.Length) page = CleanPage(args[++i]);
            else if (args[i] == "--close") close = true;
        }
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        Settings settings;
        try
        {
            settings = Settings.Load(config);
        }
        catch (Exception e)
        {
            if (close) return 0;
            MessageBox.Show(Texts.Say("Agent Monitor is not set up correctly ({0}). Install it again.", e.Message), "Agent Monitor", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 2;
        }

        using (var mutex = new Mutex(false, "Local\\AgentMonitorWindow-" + settings.Id))
        {
            var end = DateTime.UtcNow.AddSeconds(10);
            for (;;)
            {
                bool mine;
                try
                {
                    mine = mutex.WaitOne(0);
                }
                catch (AbandonedMutexException)
                {
                    mine = true; // the last window was ended without closing
                }
                if (mine) break;
                if (Tell(settings, close ? "close" : "show " + page, close)) return 0;
                if (DateTime.UtcNow > end) return 3;
                Thread.Sleep(100); // it is just starting or closing
            }
            try
            {
                if (close) return 0;
                using (var form = new AppForm(settings, page)) Application.Run(form);
                return AppForm.RestartWanted ? Restart(mutex, config) : 0;
            }
            finally
            {
                if (!AppForm.RestartWanted) mutex.ReleaseMutex();
            }
        }
    }

    static int Restart(Mutex mutex, string config)
    {
        mutex.ReleaseMutex();
        Process.Start(new ProcessStartInfo(Application.ExecutablePath, "--config \"" + config + "\"") { UseShellExecute = false });
        return 0;
    }

    /// <summary>Hands a request to the window that is already open. False if it does not answer.</summary>
    static bool Tell(Settings s, string what, bool wait)
    {
        try
        {
            using (var pipe = new NamedPipeClientStream(".", "AgentMonitorWindow-" + s.Id, PipeDirection.InOut))
            {
                pipe.Connect(700);
                AllowSetForegroundWindow(-1); // the click was here, so the other process may come to the front
                var reader = new StreamReader(pipe, Encoding.UTF8);
                var writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true };
                writer.WriteLine(what);
                int pid;
                if (!int.TryParse(reader.ReadLine(), out pid)) return false;
                if (wait)
                {
                    try
                    {
                        using (var p = Process.GetProcessById(pid)) p.WaitForExit(6000);
                    }
                    catch (ArgumentException)
                    {
                        // already gone
                    }
                }
                return true;
            }
        }
        catch (TimeoutException)
        {
            return false;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }

    /// <summary>Opens a web or mail address in the user's own browser or mail program. Nothing else is ever started.</summary>
    public static void OpenOutside(string address)
    {
        Uri u;
        if (!Uri.TryCreate(address, UriKind.Absolute, out u)) return;
        if (u.Scheme != "http" && u.Scheme != "https" && u.Scheme != "mailto") return;
        var log = Environment.GetEnvironmentVariable("AM_WINDOW_LINKS"); // tests look here instead of at a real browser
        if (!string.IsNullOrEmpty(log))
        {
            File.AppendAllText(log, u.AbsoluteUri + "\n");
            return;
        }
        try
        {
            Process.Start(new ProcessStartInfo(u.AbsoluteUri) { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            // no browser is set up
        }
    }
}

sealed class AppForm : Form
{
    [DllImport("dwmapi.dll")]
    static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int w, int h, uint flags);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern uint GetDpiForWindow(IntPtr hwnd);
    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }
    const int WM_DPICHANGED = 0x02E0;
    const int DWMWA_USE_IMMERSIVE_DARK_MODE = 20;

    /// <summary>What a browser offers on a right click but makes no sense in an app.</summary>
    static readonly HashSet<string> BrowserOnly = new HashSet<string> {
        "back", "forward", "reload", "saveAs", "print", "share", "createQrCode", "webCapture", "webSelect", "inspectElement",
        "openLinkInNewWindow", "saveLinkAs", "copyImageLocation", "magnifyImage", "savePageAs",
    };

    public static bool RestartWanted;

    readonly Settings settings;
    readonly Label status = new Label();
    readonly Button again = new Button();
    readonly Dictionary<string, string> state = new Dictionary<string, string>();
    readonly DateTime opened = DateTime.UtcNow;
    WebView2 web;
    string page;
    bool dark;
    bool loaded;
    bool waiting;
    bool closing;

    string StateFile { get { return Path.Combine(settings.Data, "window.txt"); } }

    public AppForm(Settings s, string firstPage)
    {
        settings = s;
        page = firstPage;
        Text = "Agent Monitor";
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        AutoScaleMode = AutoScaleMode.None;
        ReadState();
        dark = Get("theme", SystemIsDark() ? "dark" : "light") == "dark";
        Texts.Chinese = Get("lang", Texts.Chinese ? "zh-TW" : "en") == "zh-TW";
        status.Dock = DockStyle.Fill;
        status.TextAlign = ContentAlignment.MiddleCenter;
        status.Text = Texts.Say("Starting Agent Monitor…");
        again.Text = Texts.Say("Try again");
        again.AutoSize = true;
        again.FlatStyle = FlatStyle.Flat;
        again.Padding = new Padding(8, 3, 8, 3);
        again.Visible = false;
        again.Click += delegate { Connect(); };
        Controls.Add(again);
        Controls.Add(status);
        Resize += delegate { PlaceButton(); };
        PlaceWindow();
    }

    // ------------------------------------------------------------ place and look

    static bool SystemIsDark()
    {
        var v = Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1);
        return v is int && (int)v == 0;
    }

    void ReadState()
    {
        try
        {
            foreach (var line in File.ReadAllLines(StateFile))
            {
                int i = line.IndexOf('=');
                if (i > 0) state[line.Substring(0, i)] = line.Substring(i + 1);
            }
        }
        catch (IOException)
        {
            // the first time
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    string Get(string key, string fallback)
    {
        string v;
        return state.TryGetValue(key, out v) ? v : fallback;
    }

    int Number(string key)
    {
        int v;
        return int.TryParse(Get(key, ""), NumberStyles.Integer, CultureInfo.InvariantCulture, out v) ? v : 0;
    }

    void SaveState()
    {
        var b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        state["x"] = b.X.ToString(CultureInfo.InvariantCulture);
        state["y"] = b.Y.ToString(CultureInfo.InvariantCulture);
        state["w"] = b.Width.ToString(CultureInfo.InvariantCulture);
        state["h"] = b.Height.ToString(CultureInfo.InvariantCulture);
        state["max"] = WindowState == FormWindowState.Maximized ? "1" : "0";
        state["theme"] = dark ? "dark" : "light";
        state["lang"] = Texts.Chinese ? "zh-TW" : "en";
        if (web != null && loaded) state["zoom"] = web.ZoomFactor.ToString("0.###", CultureInfo.InvariantCulture);
        try
        {
            Directory.CreateDirectory(settings.Data);
            var lines = new List<string>();
            foreach (var p in state) lines.Add(p.Key + "=" + p.Value);
            File.WriteAllLines(StateFile, lines);
        }
        catch (IOException)
        {
            // only the size is lost
        }
        catch (UnauthorizedAccessException)
        {
        }
    }

    void PlaceWindow()
    {
        StartPosition = FormStartPosition.Manual;
        var saved = new Rectangle(Number("x"), Number("y"), Number("w"), Number("h"));
        var visible = false;
        // Enough of the title bar has to be on a screen that is still there.
        foreach (var screen in Screen.AllScreens)
        {
            var bar = Rectangle.Intersect(screen.WorkingArea, new Rectangle(saved.X, saved.Y, saved.Width, 40));
            if (bar.Width >= 120 && bar.Height >= 20) visible = true;
        }
        if (saved.Width >= 300 && saved.Height >= 300 && visible)
        {
            Bounds = saved;
            if (Get("max", "0") == "1") WindowState = FormWindowState.Maximized;
            return;
        }
        var area = Screen.PrimaryScreen.WorkingArea;
        float scale;
        using (var g = Graphics.FromHwnd(IntPtr.Zero)) scale = g.DpiX / 96f;
        int w = Math.Min((int)(1280 * scale), area.Width * 92 / 100);
        int h = Math.Min((int)(860 * scale), area.Height * 92 / 100);
        Bounds = new Rectangle(area.X + (area.Width - w) / 2, area.Y + (area.Height - h) / 2, w, h);
    }

    void PlaceButton()
    {
        again.Location = new Point((ClientSize.Width - again.Width) / 2, ClientSize.Height / 2 + again.Height * 2);
    }

    void ApplyTheme()
    {
        int on = dark ? 1 : 0;
        DwmSetWindowAttribute(Handle, DWMWA_USE_IMMERSIVE_DARK_MODE, ref on, 4);
        BackColor = dark ? Color.FromArgb(28, 28, 30) : Color.White;
        status.ForeColor = dark ? Color.FromArgb(200, 200, 205) : Color.FromArgb(80, 80, 85);
        again.ForeColor = status.ForeColor;
        again.FlatAppearance.BorderColor = dark ? Color.FromArgb(90, 90, 95) : Color.FromArgb(200, 200, 205);
        if (web != null) web.DefaultBackgroundColor = BackColor;
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        float scale = GetDpiForWindow(Handle) / 96f;
        MinimumSize = new Size((int)(380 * scale), (int)(420 * scale));
        status.Font = new Font("Segoe UI", 15 * scale, GraphicsUnit.Pixel);
        again.Font = new Font("Segoe UI", 13 * scale, GraphicsUnit.Pixel);
        ApplyTheme();
    }

    protected override void WndProc(ref Message m)
    {
        // Moved to a screen with another scale: Windows says which size fits there.
        if (m.Msg == WM_DPICHANGED)
        {
            var r = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
            SetWindowPos(Handle, IntPtr.Zero, r.Left, r.Top, r.Right - r.Left, r.Bottom - r.Top, 0x0014);
        }
        base.WndProc(ref m);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        closing = true;
        SaveState();
        base.OnFormClosing(e);
    }

    // ------------------------------------------------------------ the page

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        Listen();
        // Windows 10 without the web view: the page still works in a browser.
        if (!HasWebView())
        {
            if (await Reach()) Program.OpenOutside(settings.Url + "/" + page);
            Close();
            return;
        }
        string problem = null;
        try
        {
            web = new WebView2 { Dock = DockStyle.Fill, Visible = false, DefaultBackgroundColor = BackColor };
            Controls.Add(web);
            var env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(settings.Data, "webview"), new CoreWebView2EnvironmentOptions());
            await web.EnsureCoreWebView2Async(env);
            Prepare(web.CoreWebView2);
        }
        catch (Exception ex)
        {
            problem = ex.Message;
        }
        if (closing) return;
        if (problem != null)
        {
            MessageBox.Show(this, Texts.Say("The window could not be set up: {0}\n\nAgent Monitor opens in your browser instead.", problem), "Agent Monitor", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            if (await Reach()) Program.OpenOutside(settings.Url + "/" + page);
            Close();
            return;
        }
        Connect();
    }

    static bool HasWebView()
    {
        try
        {
            return !string.IsNullOrEmpty(CoreWebView2Environment.GetAvailableBrowserVersionString());
        }
        catch (WebView2RuntimeNotFoundException)
        {
            return false;
        }
    }

    void Prepare(CoreWebView2 core)
    {
        var o = core.Settings;
        o.AreDevToolsEnabled = !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("AM_WINDOW_DEVTOOLS"));
        o.IsBuiltInErrorPageEnabled = false;
        o.IsPasswordAutosaveEnabled = false; // API keys are typed in here
        o.IsGeneralAutofillEnabled = false;
        o.IsSwipeNavigationEnabled = false;
        double zoom;
        if (double.TryParse(Get("zoom", ""), NumberStyles.Float, CultureInfo.InvariantCulture, out zoom) && zoom >= 0.3 && zoom <= 4) web.ZoomFactor = zoom;

        // Only Agent Monitor's own page is shown here. Every other link opens in the user's browser.
        core.NavigationStarting += (s, e) =>
        {
            if (IsOwn(e.Uri)) return;
            e.Cancel = true;
            if (e.IsUserInitiated) Program.OpenOutside(e.Uri);
        };
        core.NewWindowRequested += (s, e) =>
        {
            e.Handled = true;
            if (e.IsUserInitiated) Program.OpenOutside(e.Uri);
        };
        core.LaunchingExternalUriScheme += (s, e) => { e.Cancel = true; };
        // The page needs no camera, microphone, location or notifications (those come from the tray icon).
        core.PermissionRequested += (s, e) => { e.State = CoreWebView2PermissionState.Deny; };
        core.WindowCloseRequested += (s, e) => Close();
        core.DocumentTitleChanged += (s, e) => { Text = string.IsNullOrEmpty(core.DocumentTitle) ? "Agent Monitor" : core.DocumentTitle; };
        core.WebMessageReceived += (s, e) =>
        {
            if (!IsOwn(e.Source)) return;
            string m;
            try
            {
                m = e.TryGetWebMessageAsString();
            }
            catch (ArgumentException)
            {
                return;
            }
            if (m == "theme:dark" || m == "theme:light")
            {
                dark = m == "theme:dark";
                ApplyTheme();
            }
            else if (m == "lang:zh-TW" || m == "lang:en")
            {
                Texts.Chinese = m == "lang:zh-TW";
                again.Text = Texts.Say("Try again");
            }
        };
        core.ContextMenuRequested += (s, e) =>
        {
            var items = e.MenuItems;
            for (int i = items.Count - 1; i >= 0; i--) if (BrowserOnly.Contains(items[i].Name)) items.RemoveAt(i);
            for (int i = items.Count - 1; i >= 0; i--)
            {
                var separator = items[i].Kind == CoreWebView2ContextMenuItemKind.Separator;
                if (separator && (i == 0 || i == items.Count - 1 || items[i - 1].Kind == CoreWebView2ContextMenuItemKind.Separator)) items.RemoveAt(i);
            }
            if (items.Count == 0) e.Handled = true;
        };
        core.NavigationCompleted += (s, e) =>
        {
            if (closing) return;
            if (e.IsSuccess)
            {
                loaded = true;
                status.Visible = again.Visible = false;
                web.Visible = true;
                web.Focus();
            }
            else if (e.WebErrorStatus != CoreWebView2WebErrorStatus.OperationCanceled && !loaded) Connect();
        };
        core.ProcessFailed += (s, e) =>
        {
            if (closing) return;
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited || e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) core.Reload();
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                // The web view is gone for good: start over, but not in circles.
                RestartWanted = DateTime.UtcNow - opened > TimeSpan.FromSeconds(30);
                BeginInvoke((Action)Close);
            }
        };
    }

    bool IsOwn(string address)
    {
        Uri u;
        return Uri.TryCreate(address, UriKind.Absolute, out u) && u.Scheme == "http" && u.Host == "127.0.0.1" && u.Port == settings.Port && u.UserInfo == "";
    }

    /// <summary>Waits until Agent Monitor answers, starting it if necessary, and shows its page.</summary>
    async void Connect()
    {
        if (waiting) return;
        waiting = true;
        again.Visible = false;
        status.Visible = true;
        status.Text = Texts.Say("Starting Agent Monitor…");
        try
        {
            if (!await Reach())
            {
                if (closing) return;
                status.Text = Texts.Say("Agent Monitor is not running and could not be started.");
                again.Visible = true;
                again.BringToFront();
                PlaceButton();
                return;
            }
            if (closing) return;
            web.CoreWebView2.Navigate(settings.Url + "/" + page);
            page = "";
        }
        finally
        {
            waiting = false;
        }
    }

    async Task<bool> Reach()
    {
        var started = false;
        for (var end = DateTime.UtcNow.AddSeconds(45); DateTime.UtcNow < end && !closing;)
        {
            try
            {
                settings.Read();
            }
            catch (Exception)
            {
                // being written right now: the last address is still good
            }
            if (await Answers()) return true;
            if (!started)
            {
                started = true;
                StartAgent();
            }
            await Task.Delay(400);
        }
        return false;
    }

    async Task<bool> Answers()
    {
        using (var c = new TcpClient())
        {
            try
            {
                var connecting = c.ConnectAsync("127.0.0.1", settings.Port);
                if (await Task.WhenAny(connecting, Task.Delay(1500)) != connecting)
                {
                    var ignored = connecting.ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted);
                    return false;
                }
                await connecting;
                return true;
            }
            catch (SocketException)
            {
                return false;
            }
        }
    }

    void StartAgent()
    {
        if (settings.Agent == "" || !File.Exists(settings.Agent)) return;
        var p = new ProcessStartInfo(settings.Agent, "--background") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetDirectoryName(settings.Agent) };
        p.EnvironmentVariables.Remove("AGENT_MONITOR_CHILD"); // set when the tray icon of an earlier run opened this window
        try
        {
            using (Process.Start(p)) { }
        }
        catch (System.ComponentModel.Win32Exception)
        {
            // said after the wait
        }
    }

    // ------------------------------------------------------------ requests from a second start

    async void Listen()
    {
        while (!closing)
        {
            string what = null;
            try
            {
                using (var pipe = new NamedPipeServerStream("AgentMonitorWindow-" + settings.Id, PipeDirection.InOut, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous))
                {
                    await Task.Factory.FromAsync(pipe.BeginWaitForConnection, pipe.EndWaitForConnection, null);
                    var reader = new StreamReader(pipe, Encoding.UTF8);
                    var writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true };
                    var line = reader.ReadLineAsync();
                    if (await Task.WhenAny(line, Task.Delay(2000)) == line) what = await line;
                    if (what != null)
                    {
                        await writer.WriteLineAsync(Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture));
                        pipe.WaitForPipeDrain();
                    }
                }
            }
            catch (IOException)
            {
                // the other side went away
            }
            if (what == null)
            {
                await Task.Delay(50);
                continue;
            }
            if (what == "close")
            {
                Close();
                return;
            }
            if (what.StartsWith("show", StringComparison.Ordinal)) ComeForward(Program.CleanPage(what.Substring(4).Trim()));
        }
    }

    async void ComeForward(string to)
    {
        if (WindowState == FormWindowState.Minimized) WindowState = Get("max", "0") == "1" ? FormWindowState.Maximized : FormWindowState.Normal;
        Activate();
        SetForegroundWindow(Handle);
        if (!loaded)
        {
            if (to != "") page = to;
            if (web != null && web.CoreWebView2 != null) Connect();
        }
        else
        {
            if (to != "") await web.CoreWebView2.ExecuteScriptAsync("location.hash = " + new JavaScriptSerializer().Serialize(to));
            // The page is open but Agent Monitor has stopped: start it, and the page connects again by itself.
            if (!await Answers() && !closing) StartAgent();
        }
    }
}
