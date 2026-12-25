# Tray icon for Agent Monitor. Started by the agent; exits when the agent exits.
param(
    [string]$AdminUrl = 'http://127.0.0.1:7421',
    [int]$AgentPid = 0,
    [string]$LogPath = '',
    # The app's own window and its settings; without them the page opens in the browser.
    [string]$WindowExe = '',
    [string]$WindowConfig = '',
    # The installed AgentMonitor.exe (empty when running from source): enables "Uninstall".
    [string]$ExePath = ''
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

function New-StatusIcon([System.Drawing.Color]$color) {
    $bmp = New-Object System.Drawing.Bitmap 32, 32
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
    $g.Clear([System.Drawing.Color]::Transparent)
    $brush = New-Object System.Drawing.SolidBrush $color
    $g.FillEllipse($brush, 1, 1, 30, 30)
    $pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::White), 3
    $pen.LineJoin = [System.Drawing.Drawing2D.LineJoin]::Round
    $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
    $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
    $points = [System.Drawing.Point[]]@(
        (New-Object System.Drawing.Point 6, 17), (New-Object System.Drawing.Point 11, 17),
        (New-Object System.Drawing.Point 14, 9), (New-Object System.Drawing.Point 18, 23),
        (New-Object System.Drawing.Point 21, 15), (New-Object System.Drawing.Point 26, 15))
    $g.DrawLines($pen, $points)
    $g.Dispose()
    return [System.Drawing.Icon]::FromHandle($bmp.GetHicon())
}

$icons = @{
    ok   = New-StatusIcon ([System.Drawing.Color]::FromArgb(48, 164, 88))
    warn = New-StatusIcon ([System.Drawing.Color]::FromArgb(214, 140, 20))
    bad  = New-StatusIcon ([System.Drawing.Color]::FromArgb(214, 60, 52))
    off  = New-StatusIcon ([System.Drawing.Color]::FromArgb(120, 120, 128))
}

function Invoke-Agent([string]$path, [string]$method = 'GET') {
    $req = [System.Net.HttpWebRequest]::Create("$AdminUrl$path")
    $req.Method = $method
    $req.Timeout = 3000
    $req.Proxy = $null
    $req.Headers.Add('X-Agent-Client', 'tray')
    if ($method -ne 'GET') { $req.ContentLength = 0 }
    $resp = $req.GetResponse()
    try {
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream(), [System.Text.Encoding]::UTF8)
        return ($reader.ReadToEnd() | ConvertFrom-Json)
    } finally { $resp.Close() }
}

function Open-AgentMonitor([string]$page = '') {
    if ($WindowExe -and (Test-Path -LiteralPath $WindowExe) -and (Test-Path -LiteralPath $WindowConfig)) {
        $arguments = "--config `"$WindowConfig`""
        if ($page) { $arguments += " --page `"$page`"" }
        try { Start-Process -FilePath $WindowExe -ArgumentList $arguments; return } catch { }
    }
    Start-Process "$AdminUrl/$page"
}

$tray = New-Object System.Windows.Forms.NotifyIcon
$tray.Icon = $icons.off
$tray.Text = 'Agent Monitor: starting'
$tray.Visible = $true

# In English until the agent answers: it sends these in the language of its pages.
$script:texts = @{
    gone      = 'Agent Monitor: not responding'
    open      = 'Open Agent Monitor'
    pair      = 'Pair a phone...'
    log       = 'Open log'
    remove    = 'Uninstall Agent Monitor...'
    removeAsk = 'Remove Agent Monitor from this PC? It stops, and its shortcuts are removed. Your paired phone and settings are kept.'
    quit      = 'Quit Agent Monitor'
}

$menu = New-Object System.Windows.Forms.ContextMenuStrip
$open = $menu.Items.Add($texts.open)
$open.Font = New-Object System.Drawing.Font($open.Font, [System.Drawing.FontStyle]::Bold)
$open.add_Click({ Open-AgentMonitor })
$pair = $menu.Items.Add($texts.pair)
$pair.add_Click({ Open-AgentMonitor '#pc' })
if ($LogPath) {
    $log = $menu.Items.Add($texts.log)
    $log.add_Click({ if (Test-Path $LogPath) { Start-Process notepad.exe $LogPath } })
}
[void]$menu.Items.Add('-')
if ($ExePath) {
    $remove = $menu.Items.Add($texts.remove)
    $remove.add_Click({
        $answer = [System.Windows.Forms.MessageBox]::Show(
            $script:texts.removeAsk,
            'Agent Monitor', [System.Windows.Forms.MessageBoxButtons]::YesNo, [System.Windows.Forms.MessageBoxIcon]::Question)
        if ($answer -eq [System.Windows.Forms.DialogResult]::Yes) { Start-Process -FilePath $ExePath -ArgumentList 'uninstall' }
    })
}
$quit = $menu.Items.Add($texts.quit)
$quit.add_Click({
    try { [void](Invoke-Agent '/api/admin/shutdown' 'POST') } catch { }
    $tray.Visible = $false
    [System.Windows.Forms.Application]::Exit()
})
$tray.ContextMenuStrip = $menu
$items = @{ open = $open; pair = $pair; log = $log; remove = $remove; quit = $quit }

function Set-Texts($said) {
    foreach ($name in @($script:texts.Keys)) {
        $text = [string]$said.$name
        if (-not $text -or $text -eq $script:texts[$name]) { continue }
        $script:texts[$name] = $text
        if ($items[$name]) { $items[$name].Text = $text }
    }
}
$tray.add_MouseClick({ param($sender, $e) if ($e.Button -eq [System.Windows.Forms.MouseButtons]::Left) { Open-AgentMonitor } })

$script:known = @{}
$script:failures = 0

$timer = New-Object System.Windows.Forms.Timer
$timer.Interval = 300
$timer.add_Tick({
    if ($AgentPid -gt 0 -and -not (Get-Process -Id $AgentPid -ErrorAction SilentlyContinue)) {
        $tray.Visible = $false
        [System.Windows.Forms.Application]::Exit()
        return
    }
    $timer.Interval = 4000
    try {
        $s = Invoke-Agent '/api/summary'
        $script:failures = 0
        $tray.Icon = $icons[[string]$s.level]
        Set-Texts $s.texts
        $text = [string]$s.texts.tip
        if ($text.Length -gt 63) { $text = $text.Substring(0, 63) }
        $tray.Text = $text

        $now = @{}
        foreach ($p in $s.problems) {
            $id = "$($p.key)|$($p.health)"
            $now[$id] = $true
            if (-not $script:known.ContainsKey($id)) {
                $tip = [System.Windows.Forms.ToolTipIcon]::Warning
                $tray.ShowBalloonTip(8000, $p.title, $p.detail, $tip)
            }
        }
        $script:known = $now
    } catch {
        $script:failures++
        if ($script:failures -ge 2) {
            $tray.Icon = $icons.off
            $tray.Text = $script:texts.gone
        }
    }
})
$timer.Start()

[System.Windows.Forms.Application]::Run()
$tray.Dispose()
