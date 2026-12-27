[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'codex-binary-update.ps1')

function New-FixtureBundle([string]$Directory, [string]$Label) {
  New-Item -ItemType Directory -Path $Directory -Force | Out-Null
  foreach ($fileName in (Get-CodexBundleFileNames)) {
    Set-Content -LiteralPath (Join-Path $Directory $fileName) -Value "$Label-$fileName" -Encoding ascii
  }
  return Join-Path $Directory 'codex.exe'
}

function Assert-Equal($Actual, $Expected, [string]$Message) {
  if ($Actual -ne $Expected) { throw "$Message；期望=$Expected，实际=$Actual" }
}

$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) "codex-mobile-update-test-$PID-$([Guid]::NewGuid().ToString('N'))"
try {
  $runtime = Join-Path $fixtureRoot 'runtime'
  $oldBinary = New-FixtureBundle (Join-Path $fixtureRoot 'installed\old') 'old'
  $newBinary = New-FixtureBundle (Join-Path $fixtureRoot 'installed\new') 'new'
  $legacyRoot = Join-Path $fixtureRoot 'legacy-cache'
  $legacyBinary = New-FixtureBundle (Join-Path $legacyRoot 'old') 'legacy'
  $desktopRoot = Join-Path $fixtureRoot 'OpenAI.Codex_26.999.1234.0_x64__fixture'
  $desktopBinary = New-FixtureBundle (Join-Path $desktopRoot 'app\resources') 'desktop'
  $originalAssertBundle = ${function:Assert-CodexBundle}
  try {
    function Assert-CodexBundle {}
    $driveRoot = [System.IO.Path]::GetPathRoot($fixtureRoot)
    foreach ($leaf in @('codex', 'resources')) {
      $shallowSource = Join-Path $driveRoot "$leaf\codex.exe"
      Assert-Equal (Get-CodexBundleSnapshotPath -SourceBinary $shallowSource -RuntimeDir $runtime) (Join-Path $runtime "codex-bundles\$leaf\codex.exe") '浅层非打包路径应保留快照兼容性'
    }
  } finally {
    Set-Item -LiteralPath Function:Assert-CodexBundle -Value $originalAssertBundle
  }
  $originalBinRoot = ${function:Get-CodexBinRoot}
  $originalDesktopCandidates = ${function:Get-CodexDesktopBinaryCandidates}
  try {
    function Get-CodexBinRoot { return $legacyRoot }
    function Get-CodexDesktopBinaryCandidates {
      & $originalDesktopCandidates -InstallRoots @($desktopRoot)
    }
    Assert-Equal (Resolve-InstalledCodexBinary) $desktopBinary '完整桌面安装应优先于遗留缓存'
    Assert-Equal (Resolve-InstalledCodexBinary -BinRoot $legacyRoot) $legacyBinary '显式缓存路径应继续优先'
    $olderDesktop = New-FixtureBundle (Join-Path $fixtureRoot 'OpenAI.Codex_26.998.1234.0_x64__fixture\app\resources') 'older-desktop'
    $olderDesktopSnapshot = Copy-CodexBundleSnapshot -SourceBinary $olderDesktop -RuntimeDir $runtime
    $desktopSnapshot = Copy-CodexBundleSnapshot -SourceBinary $desktopBinary -RuntimeDir $runtime
    if ($olderDesktopSnapshot -eq $desktopSnapshot) { throw '不同 Desktop 版本复用了同一个 resources 快照。' }
    Assert-Equal (Get-FileHash -LiteralPath $olderDesktopSnapshot -Algorithm SHA256).Hash (Get-FileHash -LiteralPath $olderDesktop -Algorithm SHA256).Hash '新 Desktop 快照不应覆盖旧版本'
    Remove-Item -LiteralPath (Join-Path (Split-Path -Parent $desktopBinary) 'codex-command-runner.exe')
    Assert-Equal (Resolve-InstalledCodexBinary) $legacyBinary '不完整桌面安装应回退至完整遗留缓存'
  } finally {
    Set-Item -LiteralPath Function:Get-CodexBinRoot -Value $originalBinRoot
    Set-Item -LiteralPath Function:Get-CodexDesktopBinaryCandidates -Value $originalDesktopCandidates
  }
  Write-Output 'PASS: installed Desktop supersedes legacy cache while explicit paths and incomplete-bundle fallback remain intact'
  $oldSnapshot = Copy-CodexBundleSnapshot -SourceBinary $oldBinary -RuntimeDir $runtime
  $preferencePath = Set-PreferredCodexBundle -RuntimeDir $runtime -SourceBinary $oldBinary -SnapshotBinary $oldSnapshot
  $oldPreferenceHash = (Get-FileHash -LiteralPath $preferencePath -Algorithm SHA256).Hash

  $first = Register-CodexBinaryUpdate -RuntimeDir $runtime -InstalledBinary $newBinary -RunningBinary $oldBinary -RunningPid 123 -InstalledVersion 'codex-cli 2.0.0'
  Assert-Equal $first.status 'observing' '首次观察不应登记切换'
  if (Test-Path -LiteralPath (Join-Path $runtime 'pending-app-server-switch.json')) { throw '首次观察错误地写入 pending。' }

  $second = Register-CodexBinaryUpdate -RuntimeDir $runtime -InstalledBinary $newBinary -RunningBinary $oldBinary -RunningPid 123 -InstalledVersion 'codex-cli 2.0.0'
  Assert-Equal $second.status 'staged' '连续稳定两次后应预存候选'
  $pendingPath = Join-Path $runtime 'pending-app-server-switch.json'
  $pending = Read-CodexBinaryRecord -Path $pendingPath
  Assert-Equal $pending.version 'codex-cli 2.0.0' 'pending 应记录目标版本'
  if (-not (Test-CodexPendingBinarySwitch -Record $pending -Full)) { throw '预存快照没有通过完整性校验。' }
  Assert-Equal (Get-FileHash -LiteralPath $preferencePath -Algorithm SHA256).Hash $oldPreferenceHash '预存候选前不应覆盖已验证首选记录'
  Write-Output 'PASS: healthy old app-server detects and stages a stable installed upgrade'

  $newerBinary = New-FixtureBundle (Join-Path $fixtureRoot 'installed\newer') 'newer'
  $third = Register-CodexBinaryUpdate -RuntimeDir $runtime -InstalledBinary $newerBinary -RunningBinary $oldBinary -RunningPid 123 -InstalledVersion 'codex-cli 3.0.0'
  Assert-Equal $third.status 'observing' '快速连续升级应重新开始稳定观察'
  $stillPending = Read-CodexBinaryRecord -Path $pendingPath
  Assert-Equal $stillPending.version 'codex-cli 2.0.0' '新候选未稳定前应保留上一个完整 pending'
  $fourth = Register-CodexBinaryUpdate -RuntimeDir $runtime -InstalledBinary $newerBinary -RunningBinary $oldBinary -RunningPid 123 -InstalledVersion 'codex-cli 3.0.0'
  Assert-Equal $fourth.status 'staged' '最新候选稳定后应覆盖 pending'
  $latestPending = Read-CodexBinaryRecord -Path $pendingPath
  Assert-Equal $latestPending.version 'codex-cli 3.0.0' 'pending 未更新为最新稳定版本'
  Write-Output 'PASS: rapid consecutive upgrades retain the last good target until the newest is stable'

  $satisfied = Register-CodexBinaryUpdate -RuntimeDir $runtime -InstalledBinary $newerBinary -RunningBinary $latestPending.snapshotBinary -RunningPid 456 -InstalledVersion 'codex-cli 3.0.0'
  Assert-Equal $satisfied.status 'current' '运行中的目标快照应使旧 pending 变为 current'
  if (-not (Test-Path -LiteralPath $pendingPath -PathType Leaf)) { throw '只读目标判定不应删除并发标记。' }
  Write-Output 'PASS: matching running bundle consumes stale pending without blocking current'

  $pinRoot = Join-Path $fixtureRoot 'pin'
  $pinnedBinary = Copy-CodexBundleSnapshot $oldBinary $pinRoot
  $pinPath = Join-Path $pinRoot 'preferred-app-server-bundle.json'
  $pin = [ordered]@{
    pinned = $true; version = 'codex-cli 1.0.0'; snapshotBinary = $pinnedBinary
    codexSha256 = (Get-FileHash $pinnedBinary).Hash
    bundleSha256 = Get-CodexBundleContentFingerprint $pinnedBinary
  }
  Write-CodexBinaryRecord $pinPath $pin
  Assert-Equal (Get-CodexRuntimePin $pinRoot -Full).snapshotBinary $pinnedBinary '固定快照读取失败'
  foreach ($candidate in @($newBinary, $newBinary, $newerBinary, $newerBinary)) {
    Assert-Equal (Register-CodexBinaryUpdate $pinRoot $candidate $pinnedBinary -InstalledVersion 'codex-cli 2.0.0').status 'pinned' '固定后不应追随安装版本'
  }
  if (Test-Path (Join-Path $pinRoot 'pending-app-server-switch.json')) { throw '固定后不应登记自动切换' }
  $helper = Join-Path (Split-Path $pinnedBinary) 'codex-code-mode-host.exe'
  Set-Content -LiteralPath $helper -Value 'modified fixture'
  $rejected = $false
  try { Get-CodexRuntimePin $pinRoot -Full | Out-Null } catch { $rejected = $true }
  if (-not $rejected) { throw '固定快照没有检测到配套组件被改动' }
  Move-Item -LiteralPath $helper -Destination "$helper.disabled"
  $rejected = $false
  try { Get-CodexRuntimePin $pinRoot | Out-Null } catch { $rejected = $true }
  if (-not $rejected) { throw '固定快照没有检测到组件缺失' }
  Copy-Item -LiteralPath (Join-Path (Split-Path $oldBinary) 'codex-code-mode-host.exe') -Destination $helper
  $pin.pinned = $false
  Write-CodexBinaryRecord $pinPath $pin
  foreach ($expected in @('observing', 'staged')) {
    Assert-Equal (Register-CodexBinaryUpdate $pinRoot $newBinary $pinnedBinary -InstalledVersion 'codex-cli 2.0.0').status $expected '恢复跟随失败'
  }
  Write-Output 'PASS: pin blocks Desktop upgrades, detects modified and missing helpers, and unpin restores tracking'

  $invalidRecord = [ordered]@{ snapshotBinary = (Join-Path $fixtureRoot 'missing\codex.exe'); codexSha256 = 'BAD' }
  if (Test-CodexPendingBinarySwitch -Record $invalidRecord -Full) { throw '缺失 bundle 被错误接受。' }
  Write-Output 'PASS: incomplete or missing pending bundles are rejected'

  $watchSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'watch-mobile-stack.ps1') -Raw
  foreach ($guard in @('Get-AppServerIdleSnapshot -Url $AppServerUrl', '$reloadQuietCount -ge $ReloadQuietChecks', '$ReloadRetryCooldownSeconds', 'failed-auto-reload.json', '$versionPending')) {
    if (-not $watchSource.Contains($guard)) { throw "Missing automatic reload guard: $guard" }
  }
  $reloadSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'request-app-server-reload.ps1') -Raw
  foreach ($required in @('Get-ReloadBlockers', 'pending-app-server-switch.json', 'Get-CodexBinaryVersion', 'Assert-AppServerProtocol', '$healthyNewProcess', '健康进程保持运行')) {
    if (-not $reloadSource.Contains($required)) { throw "维护重载缺少保护：$required" }
  }
  $statusSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'show-autostart-status.ps1') -Raw
  foreach ($required in @('4500实际版本', '已安装版本', '版本切换', '版本等待原因', '重载等待')) {
    if (-not $statusSource.Contains($required)) { throw "状态输出缺少字段：$required" }
  }
  $ensureSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'ensure-mobile-stack.ps1') -Raw
  if ($ensureSource.IndexOf("if (`$pendingBinary)", [StringComparison]::Ordinal) -gt $ensureSource.IndexOf("elseif (`$preferredBinary)", [StringComparison]::Ordinal)) { throw '启动选择没有优先消费待切换版本。' }
  if (-not $ensureSource.Contains('Remove-Item -LiteralPath $pendingSwitchPath')) { throw '成功启动后没有消费版本 pending。' }
  if (-not $ensureSource.Contains('[switch]$ApplyPendingSwitch') -or -not $ensureSource.Contains('$ApplyPendingSwitch -and $pendingSwitch')) { throw '普通故障自愈没有与维护窗口版本切换隔离。' }
  if (-not $reloadSource.Contains('-ApplyPendingSwitch')) { throw '维护重载没有明确授权消费版本 pending。' }
  if (-not $reloadSource.Contains('Write-CodexBinaryRecord -Path $switchPath -Record $pendingSwitch')) { throw '重载失败时没有恢复版本 pending。' }
  $switchSource = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'switch-shared-app-server.ps1') -Raw
  if ($switchSource.IndexOf('Set-PreferredCodexBundle', [StringComparison]::Ordinal) -lt $switchSource.IndexOf("if (`$currentOwner", [StringComparison]::Ordinal)) { throw '旧切换入口仍在验证前覆盖首选快照。' }
  if ($watchSource.Contains('watchdog-maintenance-grace')) { throw '看门仍包含会打断活动任务的 grace 强制重载。' }
  Write-Output 'PASS: automatic switching requires quiet clients and explicitly idle tasks; retries are bounded'
} finally {
  $resolvedFixture = [System.IO.Path]::GetFullPath($fixtureRoot)
  $resolvedTemp = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
  if ($resolvedFixture.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolvedFixture)) {
    Remove-Item -LiteralPath $resolvedFixture -Recurse -Force
  }
}
