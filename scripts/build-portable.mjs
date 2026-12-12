import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackageWithOptions } from '@electron/asar';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const PKG = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));

const ELECTRON_DIST = join(PROJECT_ROOT, 'node_modules', 'electron', 'dist');
const RCEDIT_CANDIDATES = [
  join(PROJECT_ROOT, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe'),
  join(PROJECT_ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit-x64.exe'),
  join(PROJECT_ROOT, 'node_modules', 'rcedit', 'bin', 'rcedit.exe')
];
const ICON_ICO = join(PROJECT_ROOT, 'src', 'renderer', 'assets', 'icon.ico');

const EXE_NAME = 'ktn-pet.exe';
const PORTABLE_DIR_NAME = 'ktn-pet-portable';
const DIST_ROOT = join(PROJECT_ROOT, 'dist');
const OUT_DIR = join(DIST_ROOT, PORTABLE_DIR_NAME);
const ZIP_PATH = join(DIST_ROOT, `ktn-pet-v${PKG.version}-win-x64-portable.zip`);

const KEEP_LOCALES = new Set(['zh-cn.pak', 'ja.pak', 'en-us.pak']);

const skipZip = process.argv.includes('--no-zip');

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isPureAscii(str) {
  return typeof str === 'string' && /^[\x20-\x7E]+$/.test(str);
}

function createAsciiTempDir(prefix) {
  const candidates = [];
  const sysTmp = tmpdir();
  if (isPureAscii(sysTmp)) candidates.push(sysTmp);
  if (process.env.PUBLIC && isPureAscii(process.env.PUBLIC) && existsSync(process.env.PUBLIC)) {
    candidates.push(process.env.PUBLIC);
  }
  if (!candidates.includes(sysTmp)) candidates.push(sysTmp);

  let lastErr = null;
  for (const base of candidates) {
    try {
      return mkdtempSync(join(base, prefix));
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Failed to create temporary staging directory');
}

function resolveRceditPath() {
  for (const candidate of RCEDIT_CANDIDATES) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function dirSize(dir) {
  let total = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        total += statSync(full).size;
      }
    }
  }
  return total;
}

function pruneChromiumLocales(localesDir) {
  if (!existsSync(localesDir)) return { removed: 0, savedBytes: 0 };
  let removed = 0;
  let savedBytes = 0;
  for (const entry of readdirSync(localesDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (!lower.endsWith('.pak')) continue;
    if (KEEP_LOCALES.has(lower)) continue;
    const full = join(localesDir, entry.name);
    try {
      savedBytes += statSync(full).size;
      rmSync(full, { force: true });
      removed += 1;
    } catch {
      // Ignore transient unlink errors
    }
  }
  return { removed, savedBytes };
}

async function main() {
  if (process.platform !== 'win32') {
    console.error('Portable Windows packager requires win32.');
    process.exit(1);
  }
  if (!existsSync(join(ELECTRON_DIST, 'electron.exe'))) {
    console.error(`Electron dist missing: ${ELECTRON_DIST}`);
    process.exit(1);
  }
  if (!existsSync(ICON_ICO)) {
    console.error(`Brand icon missing: ${ICON_ICO}`);
    process.exit(1);
  }

  const t0 = Date.now();
  console.log(`[1/6] Cleaning output directory: ${OUT_DIR}`);
  rmSync(OUT_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });

  console.log('[2/6] Copying Electron 35 runtime (zero external dependency)...');
  cpSync(ELECTRON_DIST, OUT_DIR, {
    recursive: true,
    filter: (src) => !src.endsWith('default_app.asar') && !src.endsWith('electron.exe')
  });

  const pruned = pruneChromiumLocales(join(OUT_DIR, 'locales'));
  console.log(
    `  -> Trimmed ${pruned.removed} unused Chromium locales (kept zh-CN/ja/en-US, saved ${formatMB(pruned.savedBytes)})`
  );

  // Patch electron.exe & icon copy inside an ASCII os.tmpdir() folder (rcedit.exe breaks on non-ASCII paths)
  const rceditStageDir = createAsciiTempDir('ktn-rcedit-');
  try {
    const asciiExe = join(rceditStageDir, 'electron.exe');
    const asciiIcon = join(rceditStageDir, 'icon.ico');
    cpSync(join(ELECTRON_DIST, 'electron.exe'), asciiExe);
    cpSync(ICON_ICO, asciiIcon);

    const rceditExe = resolveRceditPath();
    if (rceditExe) {
      let rceditBin = rceditExe;
      if (!isPureAscii(rceditExe)) {
        rceditBin = join(rceditStageDir, 'rcedit.exe');
        cpSync(rceditExe, rceditBin);
      }
      console.log('[3/6] Embedding Kotone icon & Windows version metadata into exe...');
      execFileSync(rceditBin, [
        asciiExe,
        '--set-icon', asciiIcon,
        '--set-version-string', 'ProductName', PKG.productName || 'Kotone Chibigurumi Desktop Pet',
        '--set-version-string', 'FileDescription', 'Kotone Chibigurumi Desktop Pet (Portable)',
        '--set-version-string', 'CompanyName', 'ktn-nuinui-vpet',
        '--set-version-string', 'OriginalFilename', 'ktn-pet.exe',
        '--set-file-version', `${PKG.version}.0`,
        '--set-product-version', `${PKG.version}.0`
      ], { stdio: 'inherit' });
    } else {
      console.warn('[3/6] rcedit.exe not found; skipping exe icon embedding.');
    }
    cpSync(asciiExe, join(OUT_DIR, EXE_NAME));
  } finally {
    rmSync(rceditStageDir, { recursive: true, force: true });
  }

  console.log('[4/6] Packing src/ + runtime manifest into resources/app.asar (with unpacked assets)...');
  const appStageDir = createAsciiTempDir('ktn-asar-');
  const resourcesDir = join(OUT_DIR, 'resources');
  try {
    const runtimePkg = {
      name: PKG.name,
      productName: PKG.productName,
      version: PKG.version,
      private: true,
      type: PKG.type || 'module',
      description: PKG.description,
      main: PKG.main
    };
    const appContentDir = join(appStageDir, 'app');
    mkdirSync(appContentDir, { recursive: true });
    writeFileSync(join(appContentDir, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8');
    cpSync(join(PROJECT_ROOT, 'src'), join(appContentDir, 'src'), { recursive: true });

    mkdirSync(resourcesDir, { recursive: true });
    const defaultAsar = join(resourcesDir, 'default_app.asar');
    if (existsSync(defaultAsar)) rmSync(defaultAsar, { force: true });

    const stagedAsar = join(appStageDir, 'app.asar');
    await createPackageWithOptions(join(appStageDir, 'app'), stagedAsar, {
      unpack: '{**/assets/**,*.ico,*.png}'
    });
    cpSync(stagedAsar, join(resourcesDir, 'app.asar'));
    const stagedUnpacked = `${stagedAsar}.unpacked`;
    if (existsSync(stagedUnpacked)) {
      cpSync(stagedUnpacked, join(resourcesDir, 'app.asar.unpacked'), { recursive: true });
    }
  } finally {
    rmSync(appStageDir, { recursive: true, force: true });
  }

  console.log('[5/6] Copying skins/casual & offline voice-pack/ -> resources/...');
  cpSync(join(PROJECT_ROOT, 'skins', 'casual'), join(resourcesDir, 'skins', 'casual'), {
    recursive: true,
    filter: (src) => !src.endsWith('_video_pipeline_report.json')
  });
  const voicePackSrc = join(PROJECT_ROOT, 'voice-pack');
  if (existsSync(voicePackSrc)) {
    cpSync(voicePackSrc, join(resourcesDir, 'voice-pack'), { recursive: true });
  }

  // Drop a short UTF-8 README inside the portable folder for convenience
  const readmeText = [
    '藤田ことね 桌面宠物（免安装绿色版）',
    '====================================',
    '',
    `1. 直接双击 "${EXE_NAME}" 即可运行，无需安装 Node.js / npm 或其他依赖。`,
    '2. 整个文件夹可自由拷贝到任意目录或 U 盘运行。',
    '3. 默认设置与聊天记录保存在系统 %APPDATA%\\Kotone Chibigurumi Desktop Pet\\。',
    '   若需真便携随身带走，可在程序同级目录新建 "data" 文件夹，数据将自动保存至 data\\ 中。',
    '4. 皮肤素材位于 resources\\skins\\casual\\，离线ことね语音包位于 resources\\voice-pack\\（无需 GPU 或联网即可发声）。',
    ''
  ].join('\r\n');
  writeFileSync(join(OUT_DIR, 'README.txt'), readmeText, 'utf8');

  const folderBytes = dirSize(OUT_DIR);
  console.log(`  -> Portable folder ready: ${OUT_DIR} (${formatMB(folderBytes)})`);

  if (!skipZip) {
    console.log(`[6/6] Creating portable ZIP archive via PowerShell Compress-Archive: ${ZIP_PATH}`);
    if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Compress-Archive -LiteralPath $env:KTN_ZIP_SRC -DestinationPath $env:KTN_ZIP_DST -CompressionLevel Optimal -Force'
      ],
      {
        stdio: 'inherit',
        env: {
          ...process.env,
          KTN_ZIP_SRC: OUT_DIR,
          KTN_ZIP_DST: ZIP_PATH
        }
      }
    );
    const zipBytes = statSync(ZIP_PATH).size;
    console.log(`  -> Portable ZIP ready: ${ZIP_PATH} (${formatMB(zipBytes)})`);
  } else {
    console.log('[6/6] Skipped ZIP (--no-zip).');
  }

  console.log(`[DONE] Built standalone portable package in ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
