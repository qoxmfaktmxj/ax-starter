param([ValidateSet("history","click")][string]$Action, [string]$Title)
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
if ($Action -eq "history") {
    $history = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::History
    $titles = @($history.GetHistory("ISU.Workspace.Benchmark") | ForEach-Object { $_.Content.GetElementsByTagName("text").Item(0).InnerText })
    ConvertTo-Json -InputObject $titles -Compress
    exit
}
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
$root = [Windows.Automation.AutomationElement]::RootElement
$tree = [Windows.Automation.TreeScope]
$all = [Windows.Automation.Condition]::TrueCondition
$walker = [Windows.Automation.TreeWalker]::ControlViewWalker
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class FixtureShell { [DllImport("user32")] public static extern IntPtr GetForegroundWindow(); }'
$foreground = [Windows.Automation.AutomationElement]::FromHandle([FixtureShell]::GetForegroundWindow())
foreach ($win in @($foreground) + @($root.FindAll($tree::Children, $all))) {
    $procName = (Get-Process -Id $win.Current.ProcessId -ErrorAction SilentlyContinue).ProcessName
    if ($procName -notin "ShellExperienceHost","ShellHost","explorer","StartMenuExperienceHost") { continue }
    foreach ($node in $win.FindAll($tree::Descendants, $all)) {
        if ($node.Current.Name -notlike "*$Title*") { continue }
        for ($n=$node; $n -and !$n.Equals($win); $n=$walker.GetParent($n)) {
            $invoke = $null
            if ($n.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) {
                $invoke.Invoke()
                "uia"
                exit
            }
        }
    }
}
"unavailable"
