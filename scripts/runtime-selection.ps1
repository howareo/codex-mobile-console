# Explicit maintenance only. Never expose a rollback target as a watchdog pending update.
function Resolve-RuntimeSelection {
  param([string]$RuntimeDir, [string]$Target, [switch]$Stage)
  $root = [IO.Path]::GetFullPath($RuntimeDir)
  $pin = $Target -ne 'Desktop'
  if ($pin) {
    if ($Target -notmatch '^\d+\.\d+\.\d+$') { throw '需要已预存的版本号或 Desktop。' }
    $folder = Join-Path $root "codex-bundles\release-$Target"
    $record = Read-CodexBinaryRecord (Join-Path $folder 'release.json')
    $snapshot = Join-Path $folder 'codex.exe'
    if (-not $record -or $record.snapshotBinary -ne $snapshot -or $record.version -ne "codex-cli $Target" -or
        -not $record.bundleSha256 -or -not $record.codexSha256 -or
        -not (Test-CodexPendingBinarySwitch -Record $record -Full)) { throw "目标 $Target 的版本记录或四件套校验失败。" }
    $source = $snapshot
    $hash = $record.bundleSha256
  } else {
    $source = (Resolve-CodexDesktopBinary).Path
    if (-not $source) { throw '未找到完整的 Desktop 安装包。' }
    $snapshot = Get-CodexBundleSnapshotPath $source $root
    $hash = Get-CodexBundleContentFingerprint $source
  }
  foreach ($file in (Get-CodexBundleSourceFiles $source)) {
    $sig = Get-AuthenticodeSignature -LiteralPath $file.Path
    if ($sig.Status -ne 'Valid' -or $sig.SignerCertificate.Subject -notmatch 'OpenAI OpCo') { throw "组件签名未通过：$($file.Name)" }
  }
  $version = Get-CodexBinaryVersion $source
  if (-not $version -or ($pin -and $version -ne $record.version)) { throw '实测版本与目标不符。' }
  if ($Stage -and -not $pin -and -not (Test-Path -LiteralPath $snapshot)) {
    $snapshot = Copy-CodexBundleSnapshot $source $root
  }
  if (($Stage -or (Test-Path -LiteralPath $snapshot)) -and (Get-CodexBundleContentFingerprint $snapshot) -ne $hash) {
    throw '快照与来源哈希不符，拒绝覆盖。'
  }
  return [pscustomobject]@{
    pinned = $pin; version = $version; sourceBinary = $source; snapshotBinary = $snapshot
    codexSha256 = (Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash; bundleSha256 = $hash
  }
}

function Get-RuntimeWatchdog {
  $service = New-Object -ComObject Schedule.Service
  $service.Connect()
  $task = $service.GetFolder('\').GetTask('Codex Mobile Console')
  $instances = @($task.GetInstances(0))
  if ($instances.Count -ne 1 -or $instances[0].State -ne 4) { throw '看门计划任务未在独立运行，请先检查状态。' }
  $watchId = [int]$instances[0].EnginePID
  $process = Get-Process -Id $watchId -ErrorAction Stop
  $info = Get-CimInstance Win32_Process -Filter "ProcessId=$watchId"
  $script = [regex]::Escape((Join-Path $PSScriptRoot 'watch-mobile-stack.ps1'))
  if ($info.Name -ne 'pwsh.exe' -or $info.CommandLine -notmatch ('\s-File\s+"?' + $script + '"?\s*$')) {
    throw '看门进程与本项目不匹配。'
  }
  return $process
}

function Resume-RuntimeWatchdog {
  $deadline = (Get-Date).AddSeconds(12)
  do {
    $task = Get-ScheduledTask -TaskName 'Codex Mobile Console' -TaskPath '\'
    if ($task.State -eq 'Ready') { Start-ScheduledTask -InputObject $task }
    Start-Sleep -Milliseconds 600
    try { $watch = Get-RuntimeWatchdog; Write-Output "看门已恢复，PID $($watch.Id)。"; return } catch { }
  } while ((Get-Date) -lt $deadline)
  throw '请检查计划任务 Codex Mobile Console：未确认看门恢复。'
}
