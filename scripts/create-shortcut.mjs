import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const PACKAGED_DIR = join(PROJECT_ROOT, 'dist', 'ktn-pet-portable');
const PACKAGED_EXE = join(PACKAGED_DIR, 'ktn-pet.exe');
const DEV_ELECTRON_EXE = join(PROJECT_ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const ICON_PATH = join(PROJECT_ROOT, 'src', 'renderer', 'assets', 'icon.ico');
const SHORTCUT_NAME = 'ktn-pet.lnk';
const LEGACY_SHORTCUT_NAME = '藤田琴音桌宠.lnk';
const DESCRIPTION = '藤田ことね 桌面宠物 (Kotone Desktop Pet)';

function psQuote(s) {
  return `'${String(s).replace(/'/g, "''")}'`;
}

function runPowerShellUtf16(script) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { encoding: 'utf8' }
  ).trim();
}

function main() {
  if (process.platform !== 'win32') {
    console.error('This shortcut creator currently supports Windows (.lnk) only.');
    process.exit(1);
  }
  const usePackaged = existsSync(PACKAGED_EXE);
  const targetExe = usePackaged ? PACKAGED_EXE : DEV_ELECTRON_EXE;
  const targetArgs = usePackaged ? '' : `"${PROJECT_ROOT}"`;
  const workDir = usePackaged ? PACKAGED_DIR : PROJECT_ROOT;
  const iconLoc = usePackaged ? `${PACKAGED_EXE},0` : `${ICON_PATH},0`;

  if (!existsSync(targetExe)) {
    console.error(`Executable not found: ${targetExe}\nRun "npm run build:portable" or "npm install" first.`);
    process.exit(1);
  }
  if (!usePackaged && !existsSync(ICON_PATH)) {
    console.error(`Brand icon not found: ${ICON_PATH}`);
    process.exit(1);
  }

  const psScript = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$desktop = [Environment]::GetFolderPath('Desktop')
$programs = [Environment]::GetFolderPath('Programs')
$targets = @(
  (Join-Path $desktop ${psQuote(SHORTCUT_NAME)}),
  (Join-Path $programs ${psQuote(SHORTCUT_NAME)}),
  (Join-Path ${psQuote(PROJECT_ROOT)} ${psQuote(SHORTCUT_NAME)})
)
$legacyTargets = @(
  (Join-Path $desktop ${psQuote(LEGACY_SHORTCUT_NAME)}),
  (Join-Path $programs ${psQuote(LEGACY_SHORTCUT_NAME)}),
  (Join-Path ${psQuote(PROJECT_ROOT)} ${psQuote(LEGACY_SHORTCUT_NAME)})
)
foreach ($legacy in $legacyTargets) {
  if (Test-Path -LiteralPath $legacy) {
    Remove-Item -LiteralPath $legacy -Force -ErrorAction SilentlyContinue
  }
}
foreach ($lnkPath in $targets) {
  $sc = $shell.CreateShortcut($lnkPath)
  $sc.TargetPath = ${psQuote(targetExe)}
  $sc.Arguments = ${psQuote(targetArgs)}
  $sc.WorkingDirectory = ${psQuote(workDir)}
  $sc.IconLocation = ${psQuote(iconLoc)}
  $sc.Description = ${psQuote(DESCRIPTION)}
  $sc.WindowStyle = 1
  $sc.Save()
  Write-Output "CREATED|$lnkPath|$($sc.TargetPath)|$($sc.Arguments)|$($sc.IconLocation)"
}
`;

  const out = runPowerShellUtf16(psScript);
  for (const line of out.split(/\r?\n/).filter(Boolean)) {
    console.log(line);
  }
}

main();
