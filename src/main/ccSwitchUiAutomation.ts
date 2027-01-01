import { spawn } from "node:child_process";

export interface CcSwitchUiAutomationTarget {
  providerName: string;
  app: string;
  invokeRefresh: boolean;
}

export interface CcSwitchUiAutomationEntry {
  id: string;
  label: string;
  percentage: number;
  unit: string;
}

export interface CcSwitchUiAutomationResult {
  entries: CcSwitchUiAutomationEntry[];
  fetchedAt: string;
}

const UIA_SCRIPT = String.raw`
$ErrorActionPreference = "Stop"
function Emit([object]$payload) {
  $json = $payload | ConvertTo-Json -Compress -Depth 4
  [Console]::Out.WriteLine([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json)))
}
function Fail([string]$code) {
  throw [Exception]::new("UIA_STAGE:$code")
}
function Nodes($root) {
  return $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)
}
function Rect($element) { return $element.Current.BoundingRectangle }
function CenterY($rect) { return ($rect.Top + $rect.Bottom) / 2 }
try {
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CcSwitchWindowFinder {
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc callback, IntPtr state);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr handle, out uint processId);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr handle);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr handle, StringBuilder value, int capacity);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr handle, StringBuilder value, int capacity);
  delegate bool EnumProc(IntPtr handle, IntPtr state);
  public static IntPtr[] Find(uint processId) {
    var result = new List<IntPtr>();
    EnumWindows((handle, state) => {
      uint candidateProcessId;
      GetWindowThreadProcessId(handle, out candidateProcessId);
      if (candidateProcessId != processId || !IsWindowVisible(handle)) return true;
      var className = new StringBuilder(128);
      var title = new StringBuilder(256);
      GetClassName(handle, className, className.Capacity);
      GetWindowText(handle, title, title.Capacity);
      if (className.ToString() == "Tauri Window" && title.ToString() == "CC Switch") result.Add(handle);
      return true;
    }, IntPtr.Zero);
    return result.ToArray();
  }
}
"@
  [Console]::InputEncoding = [Text.Encoding]::ASCII
  $inputBase64 = [Console]::In.ReadToEnd().Trim()
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($inputBase64)) | ConvertFrom-Json
  $providerName = [string]$request.providerName
  $invokeRefresh = [bool]$request.invokeRefresh
  if ([string]::IsNullOrWhiteSpace($providerName)) { Fail "missing-provider" }
  $processes = @(Get-Process -Name "cc-switch" -ErrorAction SilentlyContinue)
  if ($processes.Count -ne 1) { Fail "window-not-unique" }
  $process = $processes[0]
  $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($process.Path).ProductVersion
  if ([string]::IsNullOrWhiteSpace($version) -or -not $version.StartsWith("3.20.3")) { Fail "unsupported-version" }
  $windowHandles = [CcSwitchWindowFinder]::Find([uint32]$process.Id)
  if ($windowHandles.Count -ne 1) { Fail "window-not-unique" }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($windowHandles[0])
  if ($null -eq $root) { Fail "window-unavailable" }
  $nodes = Nodes $root
  $providerTitles = @($nodes | Where-Object { $_.Current.ControlType.ProgrammaticName -eq "ControlType.Text" -and $_.Current.Name -eq $providerName -and -not $_.Current.IsOffscreen })
  if ($providerTitles.Count -eq 0 -and $invokeRefresh) {
    $usageTabs = @($nodes | Where-Object { $_.Current.ControlType.ProgrammaticName -eq "ControlType.TabItem" -and $_.Current.AutomationId -like "*-trigger-usage" -and -not $_.Current.IsOffscreen })
    if ($usageTabs.Count -ne 1) { Fail "usage-tab-not-unique" }
    $selection = $null
    if ($usageTabs[0].TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$selection)) { $selection.Select() }
    elseif ($usageTabs[0].TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$selection)) { $selection.Invoke() }
    else { Fail "usage-tab-not-invokable" }
    Start-Sleep -Milliseconds 350
    $nodes = Nodes ([System.Windows.Automation.AutomationElement]::FromHandle($windowHandles[0]))
    $providerTitles = @($nodes | Where-Object { $_.Current.ControlType.ProgrammaticName -eq "ControlType.Text" -and $_.Current.Name -eq $providerName -and -not $_.Current.IsOffscreen })
  }
  if ($providerTitles.Count -ne 1) { Fail "provider-not-unique" }
  $title = $providerTitles[0]
  $titleRect = Rect $title
  $buttons = @($nodes | Where-Object { $_.Current.ControlType.ProgrammaticName -eq "ControlType.Button" -and -not $_.Current.IsOffscreen })
  $refreshButtons = @($buttons | Where-Object {
    $_.Current.Name -match "^刷新" -and [Math]::Abs((CenterY (Rect $_)) - (CenterY $titleRect)) -le 16
  })
  if ($refreshButtons.Count -ne 1) { Fail "refresh-not-unique" }
  $refresh = $refreshButtons[0]
  if ($invokeRefresh) {
    $invoke = $null
    if (-not $refresh.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$invoke)) { Fail "refresh-not-invokable" }
    $invoke.Invoke()
    $sawDisabled = $false
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
      Start-Sleep -Milliseconds 100
      try { $enabled = $refresh.Current.IsEnabled } catch { $enabled = $false }
      if (-not $enabled) { $sawDisabled = $true }
      if ($sawDisabled -and $enabled) { break }
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $sawDisabled -or -not $enabled) { Fail "refresh-timeout" }
    $nodes = Nodes ([System.Windows.Automation.AutomationElement]::FromHandle($windowHandles[0]))
  }
  $bandLeft = [Math]::Min($titleRect.Left, (Rect $refresh).Left) - 40
  $bandRight = [Math]::Max($titleRect.Right, (Rect $refresh).Right) + 40
  $bandTop = $titleRect.Bottom
  $bandBottom = $titleRect.Bottom + 90
  $labels = @()
  $percentages = @()
  foreach ($node in $nodes) {
    if ($node.Current.ControlType.ProgrammaticName -ne "ControlType.Text" -or $node.Current.IsOffscreen) { continue }
    $rect = Rect $node
    if ($rect.Left -lt $bandLeft -or $rect.Right -gt $bandRight -or $rect.Top -lt $bandTop -or $rect.Bottom -gt $bandBottom) { continue }
    $name = [string]$node.Current.Name
    if ($name -match "(?i)错误|失败|error|timeout|超时") { Fail "provider-query-error" }
    foreach ($match in [regex]::Matches($name, "(?<![0-9])([0-9]{1,3}(?:\.[0-9]+)?)\s*%")) {
      $value = [double]$match.Groups[1].Value
      if ($value -ge 0 -and $value -le 100) { $percentages += [pscustomobject]@{ value = $value; x = ($rect.Left + $rect.Right) / 2 } }
    }
    foreach ($match in [regex]::Matches($name, "(?<![0-9])([0-9]{1,3}(?:分钟|小时|天|周|月|日))")) {
      $labels += [pscustomobject]@{ value = $match.Groups[1].Value; x = ($rect.Left + $rect.Right) / 2 }
    }
  }
  $entries = @()
  $index = 0
  foreach ($percentage in $percentages | Sort-Object x) {
    $label = ($labels | Sort-Object @{ Expression = { [Math]::Abs($_.x - $percentage.x) } } | Select-Object -First 1).value
    if ([string]::IsNullOrWhiteSpace($label)) { $label = "用量" }
    if (-not ($entries | Where-Object { $_.label -eq $label })) {
      $entries += [ordered]@{ id = "ccswitch-uia-$index"; label = $label; percentage = $percentage.value; unit = "%" }
      $index++
    }
    if ($entries.Count -ge 12) { break }
  }
  if ($entries.Count -eq 0) { Fail "quota-not-found" }
  Emit ([ordered]@{ ok = $true; fetchedAt = [DateTime]::UtcNow.ToString("o"); entries = @($entries) })
} catch {
  $message = $_.Exception.Message
  $code = if ($message -match '^UIA_STAGE:([A-Za-z0-9-]+)$') { $Matches[1] } else { "uia-failed" }
  Emit ([ordered]@{ ok = $false; error = $code })
}
`;

export function queryCcSwitchUsageViaUiAutomation(
  target: CcSwitchUiAutomationTarget,
  signal?: AbortSignal,
): Promise<CcSwitchUiAutomationResult> {
  return new Promise((resolve, reject) => {
    const encodedScript = Buffer.from(UIA_SCRIPT, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encodedScript], {
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("CC Switch UI automation timed out"));
    }, 20_000);
    const abort = () => {
      child.kill();
      finish(new Error("CC Switch UI automation aborted"));
    };
    const finish = (error?: Error, result?: CcSwitchUiAutomationResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (error) reject(error);
      else if (result) resolve(result);
      else reject(new Error("CC Switch UI automation returned no result"));
    };
    signal?.addEventListener("abort", abort, { once: true });
    child.stdout.setEncoding("ascii");
    child.stdout.on("data", (chunk: string) => { output += chunk.slice(0, 256_000); });
    child.on("error", () => finish(new Error("CC Switch UI automation unavailable")));
    child.on("close", () => {
      try {
        const json = Buffer.from(output.trim(), "base64").toString("utf8");
        const parsed = JSON.parse(json) as { ok?: boolean; error?: string; fetchedAt?: string; entries?: CcSwitchUiAutomationEntry[] };
        if (!parsed.ok || !Array.isArray(parsed.entries) || typeof parsed.fetchedAt !== "string") {
          finish(new Error(`CC Switch UI automation failed: ${typeof parsed.error === "string" ? parsed.error.slice(0, 48) : "unknown"}`));
          return;
        }
        const entries = parsed.entries.filter((entry) => typeof entry?.id === "string"
          && typeof entry.label === "string" && entry.label.length <= 32
          && Number.isFinite(entry.percentage) && entry.percentage >= 0 && entry.percentage <= 100).slice(0, 12);
        if (!entries.length) { finish(new Error("CC Switch UI automation returned no quota")); return; }
        finish(undefined, { entries, fetchedAt: parsed.fetchedAt });
      } catch {
        finish(new Error("CC Switch UI automation returned invalid data"));
      }
    });
    child.stdin.end(Buffer.from(JSON.stringify({ providerName: target.providerName, app: target.app, invokeRefresh: target.invokeRefresh }), "utf8").toString("base64"));
  });
}
