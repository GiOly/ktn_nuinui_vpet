/**
 * Secure, zero-dependency GitHub Releases SHA-256 delta updater for portable Windows ktn-pet.
 *
 * Design highlights:
 *   - Pulls `update-manifest.json` directly from GitHub Releases `/releases/latest/download/` (zero API rate limit).
 *   - Computes local SHA-256 diff across `resources/app.asar`, `resources/app.asar.unpacked/**`,
 *     `resources/skins/casual/**`, and `resources/voice-pack/**` — downloading ONLY changed files
 *     (~1.1 MB for typical code updates, ~3 MB for asset fixes; never re-downloads 170 MB Electron runtime).
 *   - Enforces strict HTTPS GitHub host allowlist, strict `resources/` relative path jail (zero path traversal,
 *     never touches `data/` or `%APPDATA%`), gzip inflation cap, and end-to-end SHA-256 verification.
 *   - Uses a detached UTF-8 BOM PowerShell 5.1 applier reading a UTF-8 JSON plan to wait for all `ktn-pet.exe`
 *     handles to release, back up existing files, copy + verify SHA-256, auto-rollback on any error,
 *     record `just-updated.json`, and relaunch the updated portable executable cleanly.
 */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { gunzipSync } from 'node:zlib';

// Electron patches `node:fs` to mount any `*.asar` path as a virtual archive, which causes
// `writeFileSync(".../app.asar")` to throw `Error: Invalid package ...` and `readFileSync(".../app.asar")`
// to throw `ENOENT`. Use Electron's built-in unpatched `original-fs` (falling back to `node:fs` under Node tests).
const _require = createRequire(import.meta.url);
const rawFs = (() => {
  try {
    return _require('original-fs');
  } catch {
    return nodeFs;
  }
})();
const {
  accessSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync
} = rawFs;
const fsConstants = rawFs.constants || nodeFs.constants;

export const DEFAULT_GITHUB_REPO = 'GiOly/ktn_nuinui_vpet';
export const DEFAULT_MANIFEST_URL = `https://github.com/${DEFAULT_GITHUB_REPO}/releases/latest/download/update-manifest.json`;
export const DEFAULT_RELEASES_URL = `https://github.com/${DEFAULT_GITHUB_REPO}/releases/latest`;

const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const MAX_SINGLE_FILE_BYTES = 128 * 1024 * 1024;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;
const SHA256_RE = /^[0-9a-f]{64}$/i;

const ALLOWED_TREE_PREFIXES = Object.freeze([
  'resources/app.asar.unpacked/',
  'resources/skins/casual/',
  'resources/voice-pack/'
]);

const ALLOWED_CDN_HOSTS = new Set([
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
]);

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256FileSafe(absPath) {
  try {
    if (!existsSync(absPath)) return null;
    return sha256Buffer(readFileSync(absPath));
  } catch {
    return null;
  }
}

export function parseSemver(raw) {
  const cleaned = String(raw || '').trim().replace(/^v/i, '').split(/[-+]/)[0];
  const parts = cleaned.split('.');
  if (parts.length < 1 || parts.length > 4) return null;
  const nums = [0, 0, 0];
  for (let i = 0; i < 3; i += 1) {
    if (parts[i] === undefined) {
      nums[i] = 0;
      continue;
    }
    if (!/^\d+$/.test(parts[i])) return null;
    nums[i] = Number.parseInt(parts[i], 10);
  }
  return nums;
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return String(a || '').localeCompare(String(b || ''));
  }
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

export function normalizeSafeUpdateRelPath(relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) return null;
  if (/[\0\r\n]/.test(relPath)) return null;
  const norm = relPath.replace(/\\/g, '/').trim();
  if (norm.startsWith('/') || /^[a-zA-Z]:/.test(norm)) return null;
  const segments = norm.split('/');
  if (segments.some((s) => !s || s === '.' || s === '..')) return null;
  const clean = segments.join('/');
  if (clean === 'resources/app.asar') return clean;
  if (ALLOWED_TREE_PREFIXES.some((prefix) => clean.startsWith(prefix) && clean.length > prefix.length)) {
    return clean;
  }
  return null;
}

export function isAllowedUpdateUrl(rawUrl, repo = DEFAULT_GITHUB_REPO) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const repoPrefix = `/${String(repo || DEFAULT_GITHUB_REPO).toLowerCase()}/`;
  if (host === 'github.com' || host === 'raw.githubusercontent.com') {
    return u.pathname.toLowerCase().startsWith(repoPrefix);
  }
  if (ALLOWED_CDN_HOSTS.has(host)) {
    return true;
  }
  return false;
}

function resolveInsideDir(rootDir, safeRel) {
  const base = resolve(rootDir);
  const target = resolve(base, ...safeRel.split('/'));
  if (target === base || !target.startsWith(`${base}${sep}`)) {
    throw new Error(`Refused path outside install directory: ${safeRel}`);
  }
  return target;
}

function walkRelativeFiles(installDir, treePrefix) {
  const out = [];
  const treeAbs = resolve(installDir, ...treePrefix.replace(/\/$/, '').split('/'));
  if (!existsSync(treeAbs)) return out;
  const stack = [treeAbs];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        const rel = relative(installDir, full).replace(/\\/g, '/');
        const safe = normalizeSafeUpdateRelPath(rel);
        if (safe) out.push(safe);
      }
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

export function validateManifest(manifest, { repo = DEFAULT_GITHUB_REPO } = {}) {
  if (!manifest || typeof manifest !== 'object') {
    throw new Error('更新清单格式无效（非 JSON 对象）');
  }
  if (Number(manifest.schemaVersion) !== 1) {
    throw new Error(`不支持的更新清单版本：${manifest.schemaVersion}`);
  }
  if (!parseSemver(manifest.version)) {
    throw new Error(`更新清单版本号无效：${manifest.version}`);
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) {
    throw new Error('更新清单缺少文件列表');
  }

  const normalizedFiles = [];
  const seen = new Set();
  for (const item of manifest.files) {
    const safePath = normalizeSafeUpdateRelPath(item?.path);
    if (!safePath) {
      throw new Error(`更新清单包含非法文件路径：${String(item?.path || '')}`);
    }
    if (seen.has(safePath)) continue;
    seen.add(safePath);
    const sha256 = String(item?.sha256 || '').toLowerCase();
    if (!SHA256_RE.test(sha256)) {
      throw new Error(`文件 ${safePath} 缺少合法 SHA-256 校验值`);
    }
    const encoding = item?.encoding === 'gzip' ? 'gzip' : 'identity';
    const downloadSha256 = item?.downloadSha256 ? String(item.downloadSha256).toLowerCase() : (encoding === 'identity' ? sha256 : null);
    if (downloadSha256 && !SHA256_RE.test(downloadSha256)) {
      throw new Error(`文件 ${safePath} 缺少合法下载校验值`);
    }
    const url = String(item?.url || '');
    if (!isAllowedUpdateUrl(url, repo)) {
      throw new Error(`拒绝非官方受信任更新地址：${url}`);
    }
    const size = Math.max(0, Number(item?.size) || 0);
    const downloadSize = Math.max(0, Number(item?.downloadSize) || size);
    if (size > MAX_SINGLE_FILE_BYTES || downloadSize > MAX_SINGLE_FILE_BYTES) {
      throw new Error(`文件 ${safePath} 超过单文件安全上限`);
    }
    normalizedFiles.push({
      path: safePath,
      sha256,
      size,
      encoding,
      downloadSize,
      downloadSha256,
      url
    });
  }

  const releaseUrl = isAllowedUpdateUrl(manifest.releaseUrl, repo)
    ? manifest.releaseUrl
    : `https://github.com/${repo}/releases/tag/${encodeURIComponent(manifest.tag || `v${manifest.version}`)}`;
  const fullZipUrl = isAllowedUpdateUrl(manifest.fullZipUrl, repo)
    ? manifest.fullZipUrl
    : null;

  return {
    schemaVersion: 1,
    version: String(manifest.version).trim().replace(/^v/i, ''),
    tag: String(manifest.tag || `v${manifest.version}`).trim(),
    publishedAt: typeof manifest.publishedAt === 'string' ? manifest.publishedAt : '',
    electronVersion: typeof manifest.electronVersion === 'string' ? manifest.electronVersion : '',
    minElectronMajor: Math.max(1, Number.parseInt(String(manifest.minElectronMajor || 35), 10) || 35),
    releaseUrl,
    fullZipUrl,
    notes: typeof manifest.notes === 'string' ? manifest.notes.trim() : '',
    files: normalizedFiles
  };
}

export function computeDeltaPlan({
  manifest,
  installDir,
  currentElectronMajor = 35,
  repo = DEFAULT_GITHUB_REPO,
  canInspectLocal = true
}) {
  const valid = validateManifest(manifest, { repo });
  const requiresFullPackage = valid.minElectronMajor > (Number(currentElectronMajor) || 35);
  const manifestPathSet = new Set(valid.files.map((f) => f.path));

  const changedFiles = [];
  let totalDownloadBytes = 0;
  let totalUnpackedBytes = 0;

  for (const f of valid.files) {
    let needsUpdate = true;
    if (canInspectLocal && installDir) {
      const localAbs = resolveInsideDir(installDir, f.path);
      const localHash = sha256FileSafe(localAbs);
      if (localHash && localHash.toLowerCase() === f.sha256) {
        needsUpdate = false;
      }
    }
    if (needsUpdate) {
      changedFiles.push(f);
      totalDownloadBytes += f.downloadSize || f.size;
      totalUnpackedBytes += f.size;
    }
  }

  const deletions = [];
  if (canInspectLocal && installDir && existsSync(join(installDir, 'resources'))) {
    for (const prefix of ALLOWED_TREE_PREFIXES) {
      for (const localRel of walkRelativeFiles(installDir, prefix)) {
        if (!manifestPathSet.has(localRel)) {
          deletions.push(localRel);
        }
      }
    }
  }

  return {
    version: valid.version,
    tag: valid.tag,
    publishedAt: valid.publishedAt,
    notes: valid.notes,
    releaseUrl: valid.releaseUrl,
    fullZipUrl: valid.fullZipUrl,
    minElectronMajor: valid.minElectronMajor,
    requiresFullPackage,
    totalFiles: valid.files.length,
    changedFiles,
    deletions,
    totalDownloadBytes,
    totalUnpackedBytes
  };
}

/**
 * Generates the UTF-8 BOM Windows PowerShell 5.1 applier script that safely swaps staged delta files
 * after `ktn-pet.exe` exits, verifies SHA-256 on every written file, rolls back cleanly on any failure,
 * and relaunches the updated portable executable.
 *
 * Uses .NET `[System.IO.File]` / `[System.IO.Directory]` / `[System.Security.Cryptography.SHA256]`
 * directly so paths containing PowerShell wildcard characters (`[`, `]`), spaces, `&`, `%`, or CJK
 * characters never fail. Wraps the entire execution inside `try / catch / finally` so failures are
 * always logged and the executable is always relaunched.
 */
export function buildWindowsApplyScript() {
  return [
    'param([Parameter(Mandatory=$true)][string]$PlanPath)',
    '$ErrorActionPreference = "Stop"',
    '',
    '$script:LogPath = $null',
    '$script:ErrPath = $null',
    'try {',
    '  $stagingGuess = Split-Path -Parent $PlanPath',
    '  $userDataGuess = Split-Path -Parent $stagingGuess',
    '  if ($userDataGuess) {',
    '    $script:LogPath = Join-Path $userDataGuess "update-apply.log"',
    '    $script:ErrPath = Join-Path $userDataGuess "update-apply-error.log"',
    '  }',
    '} catch {}',
    '',
    'function Write-Log([string]$msg) {',
    '  if ($script:LogPath) {',
    '    try {',
    '      $line = "[" + (Get-Date -Format "o") + "] " + $msg + [Environment]::NewLine',
    '      [System.IO.File]::AppendAllText($script:LogPath, $line, (New-Object System.Text.UTF8Encoding($false)))',
    '    } catch {}',
    '  }',
    '}',
    '',
    'function Ensure-Dir([string]$dir) {',
    '  if ($dir) { [System.IO.Directory]::CreateDirectory($dir) | Out-Null }',
    '}',
    '',
    'function Remove-DirSafe([string]$dir) {',
    '  if (-not $dir) { return }',
    '  try {',
    '    if ([System.IO.Directory]::Exists($dir)) {',
    '      [System.IO.Directory]::Delete($dir, $true)',
    '    }',
    '  } catch {',
    '    try { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue } catch {}',
    '  }',
    '}',
    '',
    'function Get-Sha256Hex([string]$filePath) {',
    '  $sha = [System.Security.Cryptography.SHA256]::Create()',
    '  $fs = $null',
    '  try {',
    '    $fs = [System.IO.File]::OpenRead($filePath)',
    '    $hashBytes = $sha.ComputeHash($fs)',
    '    return ([System.BitConverter]::ToString($hashBytes) -replace "-", "").ToLowerInvariant()',
    '  } finally {',
    '    if ($fs) { $fs.Dispose() }',
    '    $sha.Dispose()',
    '  }',
    '}',
    '',
    'function Copy-FileSafe([string]$src, [string]$dst) {',
    '  $parent = [System.IO.Path]::GetDirectoryName($dst)',
    '  Ensure-Dir $parent',
    '  if ([System.IO.File]::Exists($dst)) {',
    '    try { [System.IO.File]::SetAttributes($dst, [System.IO.FileAttributes]::Normal) } catch {}',
    '  }',
    '  [System.IO.File]::Copy($src, $dst, $true)',
    '}',
    '',
    'function Get-MatchingAppPids([int]$targetPid, [string]$targetExe) {',
    '  $pids = New-Object System.Collections.Generic.List[int]',
    '  $seen = New-Object System.Collections.Generic.HashSet[int]',
    '  if ($targetPid -gt 0) {',
    '    try {',
    '      $p = Get-Process -Id $targetPid -ErrorAction SilentlyContinue',
    '      if ($p -and -not $p.HasExited -and $seen.Add($p.Id)) { $pids.Add($p.Id) | Out-Null }',
    '    } catch {}',
    '  }',
    '  if ($targetExe) {',
    '    $normExe = [System.IO.Path]::GetFullPath($targetExe).ToLowerInvariant()',
    '    $procName = [System.IO.Path]::GetFileNameWithoutExtension($targetExe)',
    '    if ($procName) {',
    '      try {',
    '        $procs = Get-Process -Name $procName -ErrorAction SilentlyContinue',
    '        foreach ($p in $procs) {',
    '          try {',
    '            $pPath = $p.Path',
    '            if ($pPath -and ([System.IO.Path]::GetFullPath($pPath).ToLowerInvariant() -eq $normExe) -and -not $p.HasExited -and $seen.Add($p.Id)) {',
    '              $pids.Add($p.Id) | Out-Null',
    '            }',
    '          } catch {}',
    '        }',
    '      } catch {}',
    '    }',
    '  }',
    '  return $pids.ToArray()',
    '}',
    '',
    'function Wait-AppExit([int]$targetPid, [string]$targetExe, [int]$graceSec = 12, [int]$forceSec = 8) {',
    '  $graceDeadline = (Get-Date).AddSeconds($graceSec)',
    '  while ((Get-Date) -lt $graceDeadline) {',
    '    $alivePids = @(Get-MatchingAppPids -targetPid $targetPid -targetExe $targetExe)',
    '    if ($alivePids.Count -eq 0) { return }',
    '    Start-Sleep -Milliseconds 250',
    '  }',
    '  $lingering = @(Get-MatchingAppPids -targetPid $targetPid -targetExe $targetExe)',
    '  if ($lingering.Count -gt 0) {',
    '    Write-Log ("Force-closing " + $lingering.Count + " lingering app process(es) after grace timeout")',
    '    foreach ($procId in $lingering) {',
    '      try { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } catch {}',
    '    }',
    '    $forceDeadline = (Get-Date).AddSeconds($forceSec)',
    '    while ((Get-Date) -lt $forceDeadline) {',
    '      $still = @(Get-MatchingAppPids -targetPid $targetPid -targetExe $targetExe)',
    '      if ($still.Count -eq 0) { return }',
    '      Start-Sleep -Milliseconds 250',
    '    }',
    '  }',
    '}',
    '',
    'function Wait-FileUnlocked([string]$path, [int]$retries = 48) {',
    '  if (-not [System.IO.File]::Exists($path)) { return }',
    '  for ($i = 0; $i -lt $retries; $i++) {',
    '    try {',
    '      try { [System.IO.File]::SetAttributes($path, [System.IO.FileAttributes]::Normal) } catch {}',
    '      $fs = [System.IO.File]::Open($path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)',
    '      $fs.Close()',
    '      $fs.Dispose()',
    '      return',
    '    } catch {',
    '      Start-Sleep -Milliseconds 250',
    '    }',
    '  }',
    '  throw "File remained locked after waiting: $path"',
    '}',
    '',
    '$installDir = ""',
    '$stagingDir = ""',
    '$stagingFilesDir = ""',
    '$backupDir = ""',
    '$exePath = ""',
    '$userDataDir = ""',
    '$backedUp = New-Object System.Collections.Generic.List[object]',
    '',
    'try {',
    '  Write-Log ("Applier started (PID=" + $PID + "), reading plan: " + $PlanPath)',
    '  $planRaw = [System.IO.File]::ReadAllText($PlanPath, [System.Text.Encoding]::UTF8)',
    '  $plan = $planRaw | ConvertFrom-Json',
    '  $installDir = [string]$plan.installDir',
    '  $stagingDir = [string]$plan.stagingDir',
    '  $stagingFilesDir = [string]$plan.stagingFilesDir',
    '  $backupDir = [string]$plan.backupDir',
    '  $exePath = [string]$plan.exePath',
    '  $userDataDir = [string]$plan.userDataDir',
    '  if ($userDataDir) {',
    '    $script:LogPath = Join-Path $userDataDir "update-apply.log"',
    '    $script:ErrPath = Join-Path $userDataDir "update-apply-error.log"',
    '  }',
    '',
    '  Write-Log ("Applying delta update " + $plan.fromVersion + " -> " + $plan.toVersion)',
    '  Wait-AppExit -targetPid ([int]$plan.parentPid) -targetExe $exePath -graceSec 12 -forceSec 8',
    '  Start-Sleep -Milliseconds 300',
    '',
    '  $asarTarget = Join-Path $installDir "resources\\app.asar"',
    '  Wait-FileUnlocked -path $asarTarget -retries 48',
    '',
    '  Remove-DirSafe $backupDir',
    '  Ensure-Dir $backupDir',
    '',
    '  foreach ($entry in @($plan.files)) {',
    '    if (-not $entry) { continue }',
    '    $relWin = ([string]$entry.path) -replace "/", "\\"',
    '    $src = Join-Path $stagingFilesDir $relWin',
    '    $dst = Join-Path $installDir $relWin',
    '    $bak = Join-Path $backupDir $relWin',
    '    if (-not [System.IO.File]::Exists($src)) { throw "Staged file missing: $src" }',
    '    $existed = [System.IO.File]::Exists($dst)',
    '    if ($existed) {',
    '      Copy-FileSafe $dst $bak',
    '    }',
    '    $backedUp.Add([pscustomobject]@{ dst = $dst; bak = $bak; existed = $existed }) | Out-Null',
    '    Wait-FileUnlocked -path $dst -retries 32',
    '    Copy-FileSafe $src $dst',
    '    $actualHash = Get-Sha256Hex $dst',
    '    if ($actualHash -ne ([string]$entry.sha256).ToLowerInvariant()) {',
    '      throw ("SHA-256 verification failed after copy for " + $entry.path)',
    '    }',
    '  }',
    '',
    '  if ($plan.deletions) {',
    '    foreach ($delRel in @($plan.deletions)) {',
    '      if (-not $delRel) { continue }',
    '      $relWin = ([string]$delRel) -replace "/", "\\"',
    '      $delPath = Join-Path $installDir $relWin',
    '      if ([System.IO.File]::Exists($delPath)) {',
    '        try {',
    '          [System.IO.File]::SetAttributes($delPath, [System.IO.FileAttributes]::Normal)',
    '          [System.IO.File]::Delete($delPath)',
    '        } catch {}',
    '      }',
    '    }',
    '  }',
    '',
    '  $marker = @{',
    '    fromVersion = [string]$plan.fromVersion',
    '    toVersion = [string]$plan.toVersion',
    '    notes = [string]$plan.notes',
    '    appliedAt = (Get-Date -Format "o")',
    '  } | ConvertTo-Json -Depth 4',
    '  $markerPath = Join-Path $userDataDir "just-updated.json"',
    '  [System.IO.File]::WriteAllText($markerPath, $marker, (New-Object System.Text.UTF8Encoding($false)))',
    '  Write-Log ("Delta update succeeded: v" + $plan.toVersion)',
    '} catch {',
    '  $errMsg = if ($_.Exception -and $_.Exception.Message) { $_.Exception.Message } else { ($_ | Out-String).Trim() }',
    '  Write-Log ("Update failed, rolling back: " + $errMsg)',
    '  for ($i = $backedUp.Count - 1; $i -ge 0; $i--) {',
    '    $item = $backedUp[$i]',
    '    try {',
    '      if ($item.existed -and [System.IO.File]::Exists($item.bak)) {',
    '        Copy-FileSafe $item.bak $item.dst',
    '      } elseif (-not $item.existed -and [System.IO.File]::Exists($item.dst)) {',
    '        [System.IO.File]::Delete($item.dst)',
    '      }',
    '    } catch {}',
    '  }',
    '  if ($script:ErrPath) {',
    '    try {',
    '      [System.IO.File]::WriteAllText($script:ErrPath, $errMsg, (New-Object System.Text.UTF8Encoding($false)))',
    '    } catch {}',
    '  }',
    '} finally {',
    '  Remove-Item Env:KTN_UPD_PS, Env:KTN_UPD_SCRIPT, Env:KTN_UPD_PLAN -ErrorAction SilentlyContinue',
    '  if ($exePath -and [System.IO.File]::Exists($exePath)) {',
    '    try {',
    '      Write-Log ("Relaunching updated app: " + $exePath)',
    '      $psi = New-Object System.Diagnostics.ProcessStartInfo',
    '      $psi.FileName = $exePath',
    '      $psi.WorkingDirectory = $installDir',
    '      $psi.UseShellExecute = $true',
    '      $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Normal',
    '      [System.Diagnostics.Process]::Start($psi) | Out-Null',
    '    } catch {',
    '      Write-Log ("Relaunch failed: " + $_.Exception.Message)',
    '    }',
    '  }',
    '  Start-Sleep -Milliseconds 300',
    '  Remove-DirSafe $backupDir',
    '  Remove-DirSafe $stagingDir',
    '}',
    ''
  ].join('\r\n');
}

/**
 * Builds a Windows spawn specification that reliably launches the hidden PowerShell 5.1 applier
 * from a GUI-subsystem Electron process (`ktn-pet.exe`) AND survives parent exit.
 *
 * Why `cmd.exe /d /c start "" /b` + env-var paths instead of spawning `powershell.exe` directly:
 *   1. Spawning `powershell.exe` directly with `{ detached: true }` from a GUI Electron process sets
 *      Windows `DETACHED_PROCESS` with no attached console, causing PowerShell 5.1's `ConsoleHost`
 *      to exit immediately with code 0 without executing `-File`.
 *   2. Spawning `powershell.exe` with `{ detached: false }` lets it start, but Electron terminates
 *      non-detached children when `app.exit(0)` runs.
 *   3. Launching detached `cmd.exe /d /c start "" /b "%KTN_UPD_PS%" ...` creates a hidden console host
 *      (`MainWindowHandle == 0`, zero console window flash) that survives parent exit, while passing
 *      paths exclusively via environment variables shields spaces, CJK, `()`, `[]`, `&`, `%`, and `!`
 *      from `cmd.exe` metacharacter parsing.
 */
export function buildWindowsApplierSpawnSpec({
  scriptPath,
  planPath,
  env = process.env
} = {}) {
  const sysRoot = env?.SystemRoot || env?.WINDIR || 'C:\\Windows';
  const psAbs = join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const cmdAbs = join(sysRoot, 'System32', 'cmd.exe');
  const psExe = existsSync(psAbs) ? psAbs : 'powershell.exe';
  const cmdExe = existsSync(cmdAbs) ? cmdAbs : (env?.ComSpec || 'cmd.exe');

  return {
    command: cmdExe,
    args: [
      '/d',
      '/c',
      'start',
      '""',
      '/b',
      '"%KTN_UPD_PS%"',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-WindowStyle',
      'Hidden',
      '-File',
      '"%KTN_UPD_SCRIPT%"',
      '-PlanPath',
      '"%KTN_UPD_PLAN%"'
    ],
    options: {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      windowsVerbatimArguments: true,
      cwd: tmpdir(),
      env: {
        ...env,
        KTN_UPD_PS: psExe,
        KTN_UPD_SCRIPT: resolve(String(scriptPath || '')),
        KTN_UPD_PLAN: resolve(String(planPath || ''))
      }
    }
  };
}

function isDirWritable(dirPath) {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function fetchWithTimeout(fetchImpl, url, { timeoutMs, signal, repo }) {
  if (!isAllowedUpdateUrl(url, repo)) {
    throw new Error(`拒绝访问非官方地址：${url}`);
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(new Error('请求超时')), timeoutMs);
  timer.unref?.();
  const onExternalAbort = () => ctrl.abort(signal?.reason || new Error('已取消'));
  signal?.addEventListener?.('abort', onExternalAbort, { once: true });
  try {
    const res = await fetchImpl(url, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store',
      headers: {
        'User-Agent': 'ktn-nuinui-vpet-updater',
        'Accept': 'application/json, application/octet-stream, */*'
      },
      signal: ctrl.signal
    });
    if (res?.url && !isAllowedUpdateUrl(res.url, repo)) {
      throw new Error(`拒绝重定向至非官方域名：${res.url}`);
    }
    return res;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onExternalAbort);
  }
}

async function readResponseBufferWithProgress(res, { maxBytes, onChunk }) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new Error('下载内容超出安全体积上限');
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
        onChunk?.(value.byteLength);
      }
    }
    return Buffer.concat(chunks, total);
  }
  const ab = await res.arrayBuffer();
  if (ab.byteLength > maxBytes) {
    throw new Error('下载内容超出安全体积上限');
  }
  onChunk?.(ab.byteLength);
  return Buffer.from(ab);
}

export function createUpdaterService({
  currentVersion = '0.0.0',
  electronVersion = process.versions?.electron || '35.0.0',
  installDir = '',
  userDataDir = '',
  exePath = '',
  isPackaged = false,
  platform = process.platform,
  repo = DEFAULT_GITHUB_REPO,
  manifestUrl = DEFAULT_MANIFEST_URL,
  fetchImpl = globalThis.fetch,
  spawnImpl = spawn,
  onStateChange = null
} = {}) {
  const currentElectronMajor = Math.max(1, Number.parseInt(String(electronVersion).split('.')[0], 10) || 35);
  const canSelfUpdate = Boolean(
    isPackaged &&
    platform === 'win32' &&
    installDir &&
    exePath &&
    existsSync(join(installDir, 'resources', 'app.asar'))
  );

  const stagingDir = userDataDir ? join(userDataDir, 'update-staging') : '';
  const stagingFilesDir = stagingDir ? join(stagingDir, 'files') : '';
  const backupDir = userDataDir ? join(userDataDir, 'update-backup') : '';
  const applyPlanPath = stagingDir ? join(stagingDir, 'apply-plan.json') : '';
  const applyScriptPath = stagingDir ? join(stagingDir, 'apply-update.ps1') : '';
  const justUpdatedPath = userDataDir ? join(userDataDir, 'just-updated.json') : '';
  const applyErrorPath = userDataDir ? join(userDataDir, 'update-apply-error.log') : '';

  let state = {
    status: 'idle',
    currentVersion: String(currentVersion).trim().replace(/^v/i, ''),
    electronVersion: String(electronVersion),
    canSelfUpdate,
    latestVersion: null,
    tag: null,
    notes: '',
    releaseUrl: `https://github.com/${repo}/releases/latest`,
    fullZipUrl: null,
    requiresFullPackage: false,
    changedFileCount: 0,
    deletionCount: 0,
    downloadBytes: 0,
    downloadedBytes: 0,
    progress: 0,
    currentFile: '',
    checkedAt: 0,
    error: null,
    lastApplyError: null
  };

  let pendingPlan = null;
  let inFlightCheck = null;
  let activeDownloadController = null;

  // Surface any previous rollback error cleanly once
  if (applyErrorPath && existsSync(applyErrorPath)) {
    try {
      state.lastApplyError = readFileSync(applyErrorPath, 'utf8').trim() || null;
      unlinkSync(applyErrorPath);
    } catch {
      // Ignore cleanup errors
    }
  }

  function getState() {
    return { ...state };
  }

  function setState(patch) {
    state = { ...state, ...patch };
    try {
      onStateChange?.(getState());
    } catch {
      // Never break updater flow on listener errors
    }
    return getState();
  }

  function consumeJustUpdated() {
    if (!justUpdatedPath || !existsSync(justUpdatedPath)) return null;
    try {
      const raw = JSON.parse(readFileSync(justUpdatedPath, 'utf8'));
      unlinkSync(justUpdatedPath);
      if (raw && typeof raw === 'object' && raw.toVersion) {
        return raw;
      }
    } catch {
      try { unlinkSync(justUpdatedPath); } catch { /* ignore */ }
    }
    return null;
  }

  async function checkForUpdates({ silent = false } = {}) {
    if (state.status === 'downloading' || state.status === 'applying') {
      return getState();
    }
    if (inFlightCheck) return inFlightCheck;

    inFlightCheck = (async () => {
      if (!silent) {
        setState({ status: 'checking', error: null });
      }
      try {
        if (typeof fetchImpl !== 'function') {
          throw new Error('当前运行环境不支持网络请求');
        }
        const res = await fetchWithTimeout(fetchImpl, manifestUrl, {
          timeoutMs: CHECK_TIMEOUT_MS,
          repo
        });
        if (!res.ok) {
          throw new Error(`获取更新清单失败 (HTTP ${res.status})`);
        }
        const rawBuf = await readResponseBufferWithProgress(res, { maxBytes: MAX_MANIFEST_BYTES });
        const manifest = JSON.parse(rawBuf.toString('utf8'));
        const validated = validateManifest(manifest, { repo });
        const checkedAt = Date.now();

        if (compareSemver(validated.version, state.currentVersion) <= 0) {
          pendingPlan = null;
          return setState({
            status: 'up-to-date',
            latestVersion: validated.version,
            tag: validated.tag,
            notes: validated.notes,
            releaseUrl: validated.releaseUrl,
            fullZipUrl: validated.fullZipUrl,
            requiresFullPackage: false,
            changedFileCount: 0,
            deletionCount: 0,
            downloadBytes: 0,
            downloadedBytes: 0,
            progress: 0,
            currentFile: '',
            checkedAt,
            error: null
          });
        }

        const plan = computeDeltaPlan({
          manifest: validated,
          installDir,
          currentElectronMajor,
          repo,
          canInspectLocal: canSelfUpdate
        });
        pendingPlan = plan;

        return setState({
          status: 'available',
          latestVersion: plan.version,
          tag: plan.tag,
          notes: plan.notes,
          releaseUrl: plan.releaseUrl,
          fullZipUrl: plan.fullZipUrl,
          requiresFullPackage: plan.requiresFullPackage,
          changedFileCount: plan.changedFiles.length,
          deletionCount: plan.deletions.length,
          downloadBytes: plan.totalDownloadBytes,
          downloadedBytes: 0,
          progress: 0,
          currentFile: '',
          checkedAt,
          error: null
        });
      } catch (err) {
        const message = err?.message || String(err);
        if (silent) {
          // Silent background check never hijacks UI into error state
          return getState();
        }
        return setState({
          status: 'error',
          checkedAt: Date.now(),
          error: message
        });
      } finally {
        inFlightCheck = null;
      }
    })();

    return inFlightCheck;
  }

  async function downloadUpdate() {
    if (state.status === 'downloading' || state.status === 'applying') {
      return getState();
    }
    if (!pendingPlan) {
      await checkForUpdates({ silent: false });
    }
    if (!pendingPlan || state.status !== 'available') {
      return getState();
    }
    if (!canSelfUpdate) {
      return setState({
        status: 'error',
        error: '当前处于源码开发模式，请通过 git pull 或前往发布页下载绿色便携包。'
      });
    }
    if (pendingPlan.requiresFullPackage) {
      return setState({
        status: 'error',
        error: `v${pendingPlan.version} 升级了底层 Electron 运行时，请点击「打开发布页」下载完整便携压缩包覆盖更新。`
      });
    }
    if (!isDirWritable(join(installDir, 'resources'))) {
      return setState({
        status: 'error',
        error: '当前程序目录缺少写入权限，请将桌宠文件夹移至桌面或非系统盘目录后再试。'
      });
    }
    if (!stagingDir || !userDataDir) {
      return setState({ status: 'error', error: '更新暂存目录未初始化' });
    }

    const plan = pendingPlan;
    activeDownloadController = new AbortController();
    const signal = activeDownloadController.signal;

    setState({
      status: 'downloading',
      downloadedBytes: 0,
      progress: 0,
      currentFile: '',
      error: null
    });

    try {
      rmSync(stagingDir, { recursive: true, force: true });
      mkdirSync(stagingFilesDir, { recursive: true });

      const totalBytes = Math.max(1, plan.totalDownloadBytes);
      let downloadedBytes = 0;
      let lastProgressEmit = 0;

      for (const file of plan.changedFiles) {
        if (signal.aborted) throw new Error('下载已取消');
        setState({ currentFile: file.path });

        const res = await fetchWithTimeout(fetchImpl, file.url, {
          timeoutMs: DOWNLOAD_TIMEOUT_MS,
          signal,
          repo
        });
        if (!res.ok) {
          throw new Error(`下载 ${file.path} 失败 (HTTP ${res.status})`);
        }
        const rawDownloaded = await readResponseBufferWithProgress(res, {
          maxBytes: MAX_SINGLE_FILE_BYTES,
          onChunk: (n) => {
            downloadedBytes += n;
            const now = Date.now();
            if (now - lastProgressEmit >= 80) {
              lastProgressEmit = now;
              setState({
                downloadedBytes: Math.min(downloadedBytes, totalBytes),
                progress: Math.min(0.99, downloadedBytes / totalBytes)
              });
            }
          }
        });

        if (file.downloadSha256) {
          const dlHash = sha256Buffer(rawDownloaded);
          if (dlHash !== file.downloadSha256) {
            throw new Error(`文件 ${file.path} 下载校验失败（SHA-256 不匹配）`);
          }
        }

        const finalBytes = file.encoding === 'gzip'
          ? gunzipSync(rawDownloaded, { maxOutputLength: MAX_SINGLE_FILE_BYTES })
          : rawDownloaded;

        const finalHash = sha256Buffer(finalBytes);
        if (finalHash !== file.sha256) {
          throw new Error(`文件 ${file.path} 解压校验失败（SHA-256 不匹配）`);
        }

        const stageDest = resolveInsideDir(stagingFilesDir, file.path);
        mkdirSync(dirname(stageDest), { recursive: true });
        writeFileSync(stageDest, finalBytes);
      }

      // Write UTF-8 apply plan JSON + UTF-8 BOM PowerShell 5.1 applier
      const applyPlan = {
        parentPid: process.pid,
        installDir: resolve(installDir),
        stagingDir: resolve(stagingDir),
        stagingFilesDir: resolve(stagingFilesDir),
        backupDir: resolve(backupDir),
        exePath: resolve(exePath),
        userDataDir: resolve(userDataDir),
        fromVersion: state.currentVersion,
        toVersion: plan.version,
        notes: plan.notes,
        files: plan.changedFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
        deletions: plan.deletions
      };
      writeFileSync(applyPlanPath, `${JSON.stringify(applyPlan, null, 2)}\n`, 'utf8');
      writeFileSync(applyScriptPath, `\uFEFF${buildWindowsApplyScript()}`, 'utf8');

      return setState({
        status: 'ready',
        downloadedBytes: plan.totalDownloadBytes,
        progress: 1,
        currentFile: '',
        error: null
      });
    } catch (err) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch { /* ignore */ }
      if (signal.aborted) {
        return setState({
          status: 'available',
          downloadedBytes: 0,
          progress: 0,
          currentFile: '',
          error: null
        });
      }
      return setState({
        status: 'error',
        currentFile: '',
        error: err?.message || String(err)
      });
    } finally {
      activeDownloadController = null;
    }
  }

  function cancelDownload() {
    if (activeDownloadController) {
      try { activeDownloadController.abort(); } catch { /* ignore */ }
      return true;
    }
    return false;
  }

  function applyUpdateAndRestart({ onBeforeExit = null } = {}) {
    if (state.status !== 'ready' || !pendingPlan) {
      return { ok: false, error: '当前没有已就绪的更新包' };
    }
    if (!canSelfUpdate || !existsSync(applyPlanPath) || !existsSync(applyScriptPath)) {
      return { ok: false, error: '更新脚本未就绪，请重新下载增量更新' };
    }

    // Re-verify every staged file right before spawning the external applier
    for (const f of pendingPlan.changedFiles) {
      const stagedPath = resolveInsideDir(stagingFilesDir, f.path);
      const actualHash = sha256FileSafe(stagedPath);
      if (!actualHash || actualHash !== f.sha256) {
        setState({ status: 'error', error: `暂存文件 ${f.path} 校验异常，请重新下载` });
        return { ok: false, error: state.error };
      }
    }

    setState({ status: 'applying', error: null });
    try {
      const spec = buildWindowsApplierSpawnSpec({
        scriptPath: applyScriptPath,
        planPath: applyPlanPath
      });
      const child = spawnImpl(spec.command, spec.args, spec.options);
      if (!child || (spawnImpl === spawn && !child.pid)) {
        throw new Error('无法启动后台更新程序');
      }
      child?.unref?.();
      onBeforeExit?.();
      return { ok: true, version: pendingPlan.version };
    } catch (err) {
      setState({ status: 'error', error: err?.message || String(err) });
      return { ok: false, error: state.error };
    }
  }

  return {
    getState,
    consumeJustUpdated,
    checkForUpdates,
    downloadUpdate,
    cancelDownload,
    applyUpdateAndRestart
  };
}
