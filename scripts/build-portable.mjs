import { execFileSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPackageWithOptions } from '@electron/asar';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const PKG = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));

const ELECTRON_DIST = join(PROJECT_ROOT, 'node_modules', 'electron', 'dist');
const RCEDIT_EXE = join(PROJECT_ROOT, 'node_modules', 'electron-winstaller', 'vendor', 'rcedit.exe');
const ICON_ICO = join(PROJECT_ROOT, 'src', 'renderer', 'assets', 'icon.ico');

const EXE_NAME = '藤田琴音桌宠.exe';
const PORTABLE_DIR_NAME = '藤田琴音桌宠-免安装绿色版';
const DIST_ROOT = join(PROJECT_ROOT, 'dist');
const BUILD_ASCII_DIR = join(DIST_ROOT, '_portable_stage');
const OUT_DIR = join(DIST_ROOT, PORTABLE_DIR_NAME);
const ZIP_PATH = join(DIST_ROOT, `藤田琴音桌宠-v${PKG.version}-win-x64-portable.zip`);
const STAGING_APP_DIR = join(DIST_ROOT, '_app_stage');

const skipZip = process.argv.includes('--no-zip');

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function dirSize(dir) {
  let total = 0;
  const out = execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `(Get-ChildItem -LiteralPath '${dir.replace(/'/g, "''")}' -Recurse -File | Measure-Object -Property Length -Sum).Sum`
    ],
    { encoding: 'utf8' }
  ).trim();
  total = Number(out) || 0;
  return total;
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
  rmSync(BUILD_ASCII_DIR, { recursive: true, force: true });
  rmSync(STAGING_APP_DIR, { recursive: true, force: true });
  mkdirSync(OUT_DIR, { recursive: true });
  mkdirSync(BUILD_ASCII_DIR, { recursive: true });
  mkdirSync(STAGING_APP_DIR, { recursive: true });

  console.log('[2/6] Copying Electron 35 runtime (zero external dependency)...');
  cpSync(ELECTRON_DIST, OUT_DIR, {
    recursive: true,
    filter: (src) => !src.endsWith('default_app.asar') && !src.endsWith('electron.exe')
  });

  // Patch electron.exe in an ASCII temp folder (rcedit.exe requires ASCII target paths on Windows)
  const asciiExe = join(BUILD_ASCII_DIR, 'electron.exe');
  cpSync(join(ELECTRON_DIST, 'electron.exe'), asciiExe);
  if (existsSync(RCEDIT_EXE)) {
    console.log('[3/6] Embedding Kotone icon & Windows version metadata into exe...');
    execFileSync(RCEDIT_EXE, [
      asciiExe,
      '--set-icon', ICON_ICO,
      '--set-version-string', 'ProductName', PKG.productName || 'Kotone Chibigurumi Desktop Pet',
      '--set-version-string', 'FileDescription', 'Kotone Chibigurumi Desktop Pet (Portable)',
      '--set-version-string', 'CompanyName', 'ktn-nuinui-vpet',
      '--set-version-string', 'OriginalFilename', 'KotoneDesktopPet.exe',
      '--set-file-version', `${PKG.version}.0`,
      '--set-product-version', `${PKG.version}.0`
    ], { stdio: 'inherit' });
  } else {
    console.warn('[3/6] rcedit.exe not found; skipping exe icon embedding.');
  }
  cpSync(asciiExe, join(OUT_DIR, EXE_NAME));
  rmSync(BUILD_ASCII_DIR, { recursive: true, force: true });

  console.log('[4/6] Packing src/ + runtime manifest into resources/app.asar (with unpacked assets)...');
  const runtimePkg = {
    name: PKG.name,
    productName: PKG.productName,
    version: PKG.version,
    private: true,
    type: PKG.type || 'module',
    description: PKG.description,
    main: PKG.main
  };
  writeFileSync(join(STAGING_APP_DIR, 'package.json'), `${JSON.stringify(runtimePkg, null, 2)}\n`, 'utf8');
  cpSync(join(PROJECT_ROOT, 'src'), join(STAGING_APP_DIR, 'src'), { recursive: true });

  const resourcesDir = join(OUT_DIR, 'resources');
  mkdirSync(resourcesDir, { recursive: true });
  const defaultAsar = join(resourcesDir, 'default_app.asar');
  if (existsSync(defaultAsar)) rmSync(defaultAsar, { force: true });

  await createPackageWithOptions(STAGING_APP_DIR, join(resourcesDir, 'app.asar'), {
    unpack: '{**/assets/**,*.ico,*.png}'
  });
  rmSync(STAGING_APP_DIR, { recursive: true, force: true });

  console.log('[5/6] Copying skins/ & offline voice-pack/ -> resources/...');
  cpSync(join(PROJECT_ROOT, 'skins'), join(resourcesDir, 'skins'), {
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
    '3. 个人设置、待办与聊天记录保存在系统 %APPDATA%\\Kotone Chibigurumi Desktop Pet\\。',
    '4. 皮肤素材位于 resources\\skins\\，离线琴音语音包位于 resources\\voice-pack\\（无需 GPU 或联网即可发声）。',
    ''
  ].join('\r\n');
  writeFileSync(join(OUT_DIR, '使用说明.txt'), readmeText, 'utf8');

  const folderBytes = dirSize(OUT_DIR);
  console.log(`  -> Portable folder ready: ${OUT_DIR} (${formatMB(folderBytes)})`);

  if (!skipZip) {
    console.log(`[6/6] Creating portable ZIP archive: ${ZIP_PATH}`);
    if (existsSync(ZIP_PATH)) rmSync(ZIP_PATH, { force: true });
    const pyScript = `
import os, zipfile
src = r'''${OUT_DIR}'''
dst = r'''${ZIP_PATH}'''
root_name = os.path.basename(src)
with zipfile.ZipFile(dst, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zf:
    for dp, _, fns in os.walk(src):
        for fn in fns:
            full = os.path.join(dp, fn)
            rel = os.path.join(root_name, os.path.relpath(full, src))
            zf.write(full, rel)
print('ZIP_OK', os.path.getsize(dst))
`;
    execFileSync('python', ['-c', pyScript], { stdio: 'inherit' });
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
