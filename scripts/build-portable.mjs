import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { createPackageWithOptions } from '@electron/asar';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const PROJECT_ROOT = resolve(__dirname, '..');
const PKG = JSON.parse(readFileSync(join(PROJECT_ROOT, 'package.json'), 'utf8'));

const GITHUB_REPO = 'GiOly/ktn_nuinui_vpet';
const ELECTRON_DIST = join(PROJECT_ROOT, 'node_modules', 'electron', 'dist');
const ELECTRON_PKG_PATH = join(PROJECT_ROOT, 'node_modules', 'electron', 'package.json');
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
const ZIP_NAME = `ktn-pet-v${PKG.version}-win-x64-portable.zip`;
const ZIP_PATH = join(DIST_ROOT, ZIP_NAME);
const ASAR_GZ_NAME = 'ktn-pet-app.asar.gz';
const ASAR_GZ_PATH = join(DIST_ROOT, ASAR_GZ_NAME);
const MANIFEST_PATH = join(DIST_ROOT, 'update-manifest.json');

const KEEP_LOCALES = new Set(['zh-cn.pak', 'ja.pak', 'en-us.pak']);

const skipZip = process.argv.includes('--no-zip');

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function readNotesFromArgs() {
  const idx = process.argv.indexOf('--notes-file');
  if (idx >= 0 && process.argv[idx + 1] && existsSync(process.argv[idx + 1])) {
    return readFileSync(process.argv[idx + 1], 'utf8').trim();
  }
  if (process.env.KTN_UPDATE_NOTES) {
    return String(process.env.KTN_UPDATE_NOTES).trim();
  }
  return '';
}

function walkFilesSorted(rootDir) {
  const out = [];
  if (!existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

function buildUpdateManifest({ outDir, version, asarGzPath, notes = '' }) {
  const tag = `v${version}`;
  const electronPkg = existsSync(ELECTRON_PKG_PATH)
    ? JSON.parse(readFileSync(ELECTRON_PKG_PATH, 'utf8'))
    : {};
  const electronVersion = String(electronPkg.version || '35.0.0');
  const minElectronMajor = Math.max(1, Number.parseInt(electronVersion.split('.')[0], 10) || 35);

  const files = [];

  // 1. Packed code archive (resources/app.asar -> gzipped GitHub Release asset ~1.1 MB)
  const asarPath = join(outDir, 'resources', 'app.asar');
  const asarRaw = readFileSync(asarPath);
  const asarGz = gzipSync(asarRaw, { level: 9 });
  writeFileSync(asarGzPath, asarGz);
  files.push({
    path: 'resources/app.asar',
    sha256: sha256Buffer(asarRaw),
    size: asarRaw.length,
    encoding: 'gzip',
    downloadSize: asarGz.length,
    downloadSha256: sha256Buffer(asarGz),
    url: `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${ASAR_GZ_NAME}`
  });

  // 2. Unpacked assets, casual skin media & offline voice-pack (individual immutable GitHub tag raw URLs)
  const trackedTrees = [
    { localRoot: join(outDir, 'resources', 'app.asar.unpacked'), repoPrefix: '' },
    { localRoot: join(outDir, 'resources', 'skins', 'casual'), repoPrefix: 'skins/casual/' },
    { localRoot: join(outDir, 'resources', 'voice-pack'), repoPrefix: 'voice-pack/' }
  ];

  for (const tree of trackedTrees) {
    for (const absPath of walkFilesSorted(tree.localRoot)) {
      const relFromOut = relative(outDir, absPath).replace(/\\/g, '/');
      const relFromTree = relative(tree.localRoot, absPath).replace(/\\/g, '/');
      const repoRel = `${tree.repoPrefix}${relFromTree}`;
      const raw = readFileSync(absPath);
      const encodedRepoRel = repoRel.split('/').map((seg) => encodeURIComponent(seg)).join('/');
      files.push({
        path: relFromOut,
        sha256: sha256Buffer(raw),
        size: raw.length,
        encoding: 'identity',
        downloadSize: raw.length,
        downloadSha256: sha256Buffer(raw),
        url: `https://raw.githubusercontent.com/${GITHUB_REPO}/${tag}/${encodedRepoRel}`
      });
    }
  }

  return {
    schemaVersion: 1,
    appId: PKG.name || 'ktn-nuinui-vpet',
    repo: GITHUB_REPO,
    version,
    tag,
    publishedAt: new Date().toISOString(),
    electronVersion,
    minElectronMajor,
    releaseUrl: `https://github.com/${GITHUB_REPO}/releases/tag/${tag}`,
    fullZipUrl: `https://github.com/${GITHUB_REPO}/releases/download/${tag}/${ZIP_NAME}`,
    notes,
    files
  };
}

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
    filter: (src) => !src.endsWith('_video_pipeline_report.json') && !src.endsWith('_pipeline_report.json')
  });
  const voicePackSrc = join(PROJECT_ROOT, 'voice-pack');
  if (existsSync(voicePackSrc)) {
    cpSync(voicePackSrc, join(resourcesDir, 'voice-pack'), { recursive: true });
  }

  // Drop a friendly UTF-8 (with BOM for Windows Notepad) guide inside the portable folder
  const guideText = [
    '================================================',
    `  藤田ことね 桌面宠物 · 免安装绿色版 (v${PKG.version})`,
    '  完全免费开源 · 为爱发电同人作品 · 无任何收费',
    '================================================',
    '',
    '【一、怎么打开？（必看）】',
    '1. 请先将整个压缩包【完整解压】到一个文件夹里！',
    '   ※ 不要在压缩软件预览窗口里直接双击 exe，否则会找不到动画或语音。',
    `2. 解压后双击 "${EXE_NAME}" 即可召唤ことね（无需安装任何运行环境）。`,
    '3. 如果 Windows 弹出蓝色拦截提示「Windows 已保护你的电脑」：',
    '   这是因为个人免费开源软件未购买昂贵的商业代码签名证书。',
    '   请点击弹窗里的【更多信息】→【仍要运行】即可放心启动。',
    '',
    '【二、怎么和ことね互动？】',
    '- 摸头 / 戳脸颊：会开心笑、害羞脸红冒爱心；戳太多次会鼓腮帮子生气哦～',
    '- 左键按住拖动：可以把ことね拎起来（会慌张踢腿），轻轻一甩会弹墙晕乎乎',
    '- 双击ことね：直接弹出轻量快捷对话气泡',
    '- 拖到屏幕左右边缘：ことね会贴在边边探头偷看你摸鱼',
    '- 右键ことね / 右键右下角系统托盘图标：打开动作菜单、设置、聊天、专注/免打扰模式',
    '- 点气泡右下角小喇叭：可以重播刚刚那句原声语音',
    '',
    '【三、关于语音 & AI 聊天】',
    '1. 离线原声开箱即响：日常问候、摸头、撒娇、生气、拎起、睡觉、微剧场与生日彩蛋',
    '   已内置 68 条ことね离线原声（位于 resources\\voice-pack\\），无需联网、无需显卡。',
    '2. 想和ことね自由 AI 聊天（可选）：',
    '   右键ことね →【设置】→【对话与人设】→ 勾选启用 AI，填入你自己的 API Key',
    '   （支持 DeepSeek 等 OpenAI 兼容接口）保存即可；不配置完全不影响日常离线陪伴！',
    '3. 语音/音效音量可在【设置 → 语音与音效】里随时调节。',
    '',
    '【四、常用快捷键】',
    '- Ctrl + Shift + K：快速隐藏 / 显示ことね',
    '- Ctrl + Shift + C：快速打开ことね气泡聊天',
    '- Ctrl + Shift + Q：一键开启 / 关闭彻底免打扰',
    '- Ctrl + Shift + P：一键开启 / 关闭鼠标穿透（看视频/打游戏防误点）',
    '',
    '【五、数据保存、真便携模式与在线增量更新】',
    '- 默认设置与聊天记录保存在系统 %APPDATA%\\Kotone Chibigurumi Desktop Pet\\',
    '- 如果想放进 U 盘随身带走，只需在本文件夹内新建一个名为 "data" 的空文件夹，',
    '  下次启动就会自动把配置和记录存进 data\\ 里。',
    '- 内置一键增量更新：右键ことね →【设置】→【基础陪伴与更新】可随时检查并一键升级，',
    '  仅下载变动文件（通常仅 1~3 MB），自动保留你的所有配置、人设与聊天记录。',
    '',
    '开源项目地址：https://github.com/GiOly/ktn_nuinui_vpet',
    '祝各位制作人天天开心，记得多多夸奖世界第一可爱的ことね哦～♪',
    ''
  ].join('\r\n');
  writeFileSync(join(OUT_DIR, '点我看使用说明.txt'), `\uFEFF${guideText}`, 'utf8');

  const folderBytes = dirSize(OUT_DIR);
  console.log(`  -> Portable folder ready: ${OUT_DIR} (${formatMB(folderBytes)})`);

  console.log('[6/7] Generating delta update manifest & gzipped app.asar...');
  const manifest = buildUpdateManifest({
    outDir: OUT_DIR,
    version: PKG.version,
    asarGzPath: ASAR_GZ_PATH,
    notes: readNotesFromArgs()
  });
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  console.log(
    `  -> Delta assets ready: ${ASAR_GZ_NAME} (${formatMB(statSync(ASAR_GZ_PATH).size)}) + update-manifest.json (${manifest.files.length} tracked files)`
  );

  if (!skipZip) {
    console.log(`[7/7] Creating portable ZIP archive via PowerShell Compress-Archive: ${ZIP_PATH}`);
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
