# Follows the mute button of the call app through Windows UI Automation and
# prints one JSON line whenever the state changes:
#   {"state":"muted|unmuted|unknown","app":"Teams"}
# A call app's mic button is named for what it will do: "Unmute ..." while you
# are muted, "Mute ..." while you are live. Meet says "Turn on/off microphone";
# some apps use a "Mic" toggle button instead.
$ErrorActionPreference = 'SilentlyContinue'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$A = [System.Windows.Automation.AutomationElement]
$apps = @{
  'ms-teams' = 'Teams'; 'teams' = 'Teams'; 'zoom' = 'Zoom'; 'whatsapp' = 'WhatsApp'; 'whatsapp.root' = 'WhatsApp'
  'slack' = 'Slack'; 'webex' = 'Webex'; 'ciscocollabhost' = 'Webex'; 'discord' = 'Discord'
  'chrome' = 'Chrome'; 'msedge' = 'Edge'; 'firefox' = 'Firefox'; 'brave' = 'Brave'; 'opera' = 'Opera'
}
# Buttons that mute something other than your own mic.
$skip = '\b(site|tab|notifications?|chat|conversation|channel|speakers?|video|camera|all|everyone|participants?|thread|sound|volume|others?)\b'
$mutedRx = '^(unmute( my)?( mic(rophone)?| audio)?\b|turn on (the )?microphone)'
$unmutedRx = '^(mute( my)?( mic(rophone)?| audio)?\b|turn off (the )?microphone)'
$micToggleRx = '^(mic|microphone)\b'

$buttonCond = New-Object System.Windows.Automation.PropertyCondition($A::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button)
$windowCond = [System.Windows.Automation.Condition]::TrueCondition

function Get-ButtonState($b) {
  $name = ($b.Current.Name + '').Trim().ToLower()
  if (-not $name -or $name -match $skip) { return $null }
  if ($name -match $mutedRx) { return 'muted' }
  if ($name -match $unmutedRx) { return 'unmuted' }
  if ($name -match $micToggleRx) {
    $tp = $null
    if ($b.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
      if ($tp.Current.ToggleState -eq 'On') { return 'unmuted' }
      if ($tp.Current.ToggleState -eq 'Off') { return 'muted' }
    }
  }
  return $null
}

function Find-MicButton {
  $procNames = @{}
  foreach ($w in $A::RootElement.FindAll([System.Windows.Automation.TreeScope]::Children, $windowCond)) {
    $procId = $w.Current.ProcessId
    if (-not $procNames.ContainsKey($procId)) {
      $p = Get-Process -Id $procId
      $procNames[$procId] = if ($p) { $p.ProcessName.ToLower() } else { '' }
    }
    $app = $apps[$procNames[$procId]]
    if (-not $app) { continue }
    foreach ($b in $w.FindAll([System.Windows.Automation.TreeScope]::Descendants, $buttonCond)) {
      $s = Get-ButtonState $b
      if ($s) { return @{ button = $b; app = $app; state = $s } }
    }
  }
  return $null
}

if ($env:MUTE_WATCH_ONCE) {
  # Diagnostic: one full search, timed.
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $r = Find-MicButton
  $sw.Stop()
  if ($r) { "found: $($r.app) $($r.state) '$($r.button.Current.Name)' in $($sw.ElapsedMilliseconds) ms" }
  else { "no mic button found in $($sw.ElapsedMilliseconds) ms" }
  exit
}

$cached = $null
$last = ''
$lastScan = [datetime]::MinValue
while ($true) {
  $state = 'unknown'; $app = ''
  if ($cached) {
    # Cheap path: re-read the button we already found.
    $s = Get-ButtonState $cached.button
    if ($s) { $state = $s; $app = $cached.app } else { $cached = $null }
  }
  # Full search is slower, so while no call is found do it every 3 s, not every tick.
  if (-not $cached -and ((Get-Date) - $lastScan).TotalSeconds -ge 3) {
    $lastScan = Get-Date
    $cached = Find-MicButton
    if ($cached) { $state = $cached.state; $app = $cached.app }
  }
  $line = '{"state":"' + $state + '","app":"' + $app + '"}'
  if ($line -ne $last) {
    [Console]::Out.WriteLine($line)
    [Console]::Out.Flush()
    $last = $line
  }
  Start-Sleep -Milliseconds 400
}
