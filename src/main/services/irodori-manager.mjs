/**
 * Local Irodori-TTS v5 FastAPI process lifecycle manager.
 *
 * Responsibilities:
 *   - Auto-detect sibling `../Gakumas/Irodori-TTS/.venv/Scripts/python.exe` and
 *     `../Gakumas/tools/irodori_tts/server_fastapi.py` (overridable by env vars or user config).
 *   - Validate launch target paths before spawning (reject shell binaries / non-script files / non-loopback URLs).
 *   - Non-blocking background startup with re-entrancy deduplication (`ensureStarted`) and `stopGeneration` race guard.
 *   - Probe `GET {irodoriUrl}/health` first: if already online (`status === 'ok'`), mark
 *     `external-running` and NEVER spawn a duplicate instance (protects ~2.3 GB VRAM).
 *   - Capture the latest 40 lines of stdout/stderr safely (bounded `\r` progress bar handling).
 *   - Gracefully terminate the entire child process tree on quit or parent death ONLY when `managedByApp === true`
 *     (never kill an externally started server).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export const DEFAULT_IRODORI_URL = 'http://127.0.0.1:5000';
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_STARTUP_TIMEOUT_MS = 90_000;
const MAX_RECENT_LOG_LINES = 40;
const MAX_LINE_BUFFER_CHARS = 8192;
const MAX_LOG_LINE_CHARS = 512;

const ALLOWED_RUNTIME_BASENAME = /^(?:python(?:\d+(?:\.\d+)*)?w?|py|node)(?:\.exe)?$/i;
const ALLOWED_SCRIPT_EXT = /\.(?:py|mjs|js|cjs)$/i;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const PYTHON_PARENT_GUARD_BOOTSTRAP = [
  'import ctypes, os, runpy, subprocess, sys, threading',
  'def _ktn_terminate_tree():',
  '    try:',
  '        subprocess.run(',
  '            ["taskkill", "/PID", str(os.getpid()), "/T", "/F"],',
  '            stdout=subprocess.DEVNULL,',
  '            stderr=subprocess.DEVNULL,',
  '            creationflags=0x08000000,',
  '            timeout=3,',
  '        )',
  '    except Exception:',
  '        pass',
  '    os._exit(0)',
  'def _ktn_watch_parent():',
  '    try:',
  '        pid = int(os.environ.get("IRODORI_PARENT_PID", "0"))',
  '        if pid <= 0:',
  '            return',
  '        k32 = ctypes.windll.kernel32',
  '        k32.OpenProcess.argtypes = [ctypes.c_uint32, ctypes.c_int, ctypes.c_uint32]',
  '        k32.OpenProcess.restype = ctypes.c_void_p',
  '        k32.WaitForSingleObject.argtypes = [ctypes.c_void_p, ctypes.c_uint32]',
  '        k32.WaitForSingleObject.restype = ctypes.c_uint32',
  '        k32.CloseHandle.argtypes = [ctypes.c_void_p]',
  '        h = k32.OpenProcess(0x00100000, False, pid)',
  '        if not h:',
  '            _ktn_terminate_tree()',
  '        try:',
  '            res = k32.WaitForSingleObject(h, 0xFFFFFFFF)',
  '        finally:',
  '            k32.CloseHandle(h)',
  '        if res == 0:',
  '            _ktn_terminate_tree()',
  '    except Exception:',
  '        pass',
  'threading.Thread(target=_ktn_watch_parent, name="irodori-parent-guard", daemon=True).start()',
  '_script = os.environ["IRODORI_TARGET_SCRIPT"]',
  '_script_dir = os.path.dirname(os.path.abspath(_script))',
  'if _script_dir and _script_dir not in sys.path:',
  '    sys.path.insert(0, _script_dir)',
  'sys.argv = [_script] + sys.argv[1:]',
  'runpy.run_path(_script, run_name="__main__")'
].join('\n');

function isPythonLaunchTarget(pythonPath, serverScript) {
  const exeName = basename(String(pythonPath || ''));
  const scriptPath = String(serverScript || '');
  return /python/i.test(exeName) || /\.py$/i.test(scriptPath);
}

function normalizeBaseUrl(rawUrl) {
  const s = String(rawUrl || DEFAULT_IRODORI_URL).trim();
  return (s || DEFAULT_IRODORI_URL).replace(/\/+$/, '');
}

function parseHostPort(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return { host, port };
}

function isLoopbackHost(host) {
  return LOOPBACK_HOSTS.has(String(host || '').trim().toLowerCase());
}

export function validateIrodoriLaunchPaths({ pythonPath, serverScript } = {}) {
  const py = String(pythonPath || '').trim();
  const sc = String(serverScript || '').trim();

  if (!py || /[\0\r\n]/.test(py) || !existsSync(py)) {
    return { ok: false, reason: 'missing-python', message: `未找到本地 Python 环境：${py}` };
  }
  if (!sc || /[\0\r\n]/.test(sc) || !existsSync(sc)) {
    return { ok: false, reason: 'missing-script', message: `未找到 Irodori 服务端脚本：${sc}` };
  }

  let pyStat;
  let scStat;
  try {
    pyStat = statSync(py);
    scStat = statSync(sc);
  } catch (err) {
    return { ok: false, reason: 'stat-error', message: `无法访问 Irodori 启动文件：${err?.message || err}` };
  }

  if (!pyStat.isFile()) {
    return { ok: false, reason: 'invalid-python', message: `Python 路径不是有效可执行文件：${py}` };
  }
  if (!scStat.isFile()) {
    return { ok: false, reason: 'invalid-script', message: `Irodori 服务端脚本路径不是有效文件：${sc}` };
  }

  const exeName = basename(py);
  if (!ALLOWED_RUNTIME_BASENAME.test(exeName)) {
    return {
      ok: false,
      reason: 'unsafe-executable',
      message: `拒绝启动不受支持的解释器可执行文件：${exeName}`
    };
  }
  if (!ALLOWED_SCRIPT_EXT.test(sc)) {
    return {
      ok: false,
      reason: 'unsafe-script',
      message: `拒绝启动不受支持的服务端脚本类型：${basename(sc)}`
    };
  }

  return { ok: true, pythonPath: py, serverScript: sc };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolveSleep) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolveSleep();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolveSleep();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function runTaskkillTree(pid) {
  return new Promise((resolveKill) => {
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      () => resolveKill()
    );
  });
}

export function resolveDefaultIrodoriPaths(baseDir = process.cwd()) {
  const root = resolve(baseDir || process.cwd());
  const envPython = String(process.env.IRODORI_PYTHON || '').trim();
  const envScript = String(process.env.IRODORI_SERVER_SCRIPT || '').trim();

  const candidateRoots = [root];
  let cursor = root;
  for (let depth = 0; depth < 4; depth += 1) {
    const parent = resolve(cursor, '..');
    if (parent === cursor) break;
    candidateRoots.push(parent);
    cursor = parent;
  }

  let fallbackPython = '';
  let fallbackScript = '';
  for (const base of candidateRoots) {
    const winPython = resolve(base, '..', 'Gakumas', 'Irodori-TTS', '.venv', 'Scripts', 'python.exe');
    const posixPython = resolve(base, '..', 'Gakumas', 'Irodori-TTS', '.venv', 'bin', 'python');
    const py = process.platform === 'win32'
      ? winPython
      : (existsSync(posixPython) ? posixPython : winPython);
    const sc = resolve(base, '..', 'Gakumas', 'tools', 'irodori_tts', 'server_fastapi.py');
    if (!fallbackPython) fallbackPython = py;
    if (!fallbackScript) fallbackScript = sc;
    if (existsSync(py) && existsSync(sc)) {
      fallbackPython = py;
      fallbackScript = sc;
      break;
    }
  }

  const pythonPath = envPython || fallbackPython;
  const serverScript = envScript || fallbackScript;

  return {
    pythonPath,
    serverScript,
    pythonExists: existsSync(pythonPath),
    serverScriptExists: existsSync(serverScript)
  };
}

export function createIrodoriManager({
  baseDir = process.cwd(),
  logger = console,
  onReady = null,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS
} = {}) {
  const initialDefaults = resolveDefaultIrodoriPaths(baseDir);

  let child = null;
  let spawnedUrl = null;
  let startPromise = null;
  let stopPromise = null;
  let stopping = false;
  let stopGeneration = 0;
  let startupAbort = null;
  let readyNotified = false;

  const recentLogs = [];
  const lineBuffers = { stdout: '', stderr: '' };

  const status = {
    state: 'idle', // 'idle' | 'starting' | 'running' | 'external-running' | 'stopped' | 'error'
    url: DEFAULT_IRODORI_URL,
    pid: null,
    managedByApp: false,
    models: [],
    device: null,
    lastError: null,
    pythonPath: initialDefaults.pythonPath,
    serverScript: initialDefaults.serverScript
  };

  function appendLogLine(streamName, line) {
    let text = String(line || '');
    if (text.includes('\r')) {
      const segs = text.split('\r').filter((s) => s.length > 0);
      text = segs.length > 0 ? segs[segs.length - 1] : '';
    }
    const cleaned = text.trimEnd();
    if (!cleaned) return;
    const clipped = cleaned.length > MAX_LOG_LINE_CHARS
      ? `${cleaned.slice(0, MAX_LOG_LINE_CHARS)}…`
      : cleaned;
    const entry = streamName === 'stderr' ? `[stderr] ${clipped}` : clipped;
    recentLogs.push(entry);
    if (recentLogs.length > MAX_RECENT_LOG_LINES) {
      recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOG_LINES);
    }
  }

  function consumeStreamChunk(streamName, chunk) {
    const text = String(chunk || '');
    const combined = lineBuffers[streamName] + text;
    const parts = combined.split(/\r?\n/);
    let tail = parts.pop() ?? '';
    if (tail.includes('\r')) {
      // Collapse CR-only progress bars (e.g. tqdm) so lineBuffers never grows unboundedly
      const lastCr = tail.lastIndexOf('\r');
      tail = tail.slice(lastCr + 1);
    }
    if (tail.length > MAX_LINE_BUFFER_CHARS) {
      tail = tail.slice(-MAX_LINE_BUFFER_CHARS);
    }
    lineBuffers[streamName] = tail;
    for (const line of parts) {
      appendLogLine(streamName, line);
    }
  }

  function flushLineBuffers() {
    for (const streamName of ['stdout', 'stderr']) {
      if (lineBuffers[streamName]) {
        appendLogLine(streamName, lineBuffers[streamName]);
        lineBuffers[streamName] = '';
      }
    }
  }

  function resolvePaths(voiceCfg = {}) {
    const defaults = resolveDefaultIrodoriPaths(baseDir);
    const cfgPython = String(voiceCfg?.irodoriPythonPath || '').trim();
    const cfgScript = String(voiceCfg?.irodoriServerScript || '').trim();
    const pythonPath = cfgPython || defaults.pythonPath;
    const serverScript = cfgScript || defaults.serverScript;
    return {
      pythonPath,
      serverScript,
      pythonExists: existsSync(pythonPath),
      serverScriptExists: existsSync(serverScript)
    };
  }

  async function probeHealth(url, timeoutMs = probeTimeoutMs, externalSignal = null) {
    if (externalSignal?.aborted) {
      return { ok: false, aborted: true };
    }
    try {
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = externalSignal && typeof AbortSignal.any === 'function'
        ? AbortSignal.any([timeoutSignal, externalSignal])
        : timeoutSignal;
      const res = await fetch(`${url}/health`, {
        method: 'GET',
        signal
      });
      if (!res.ok) {
        return { ok: false, statusCode: res.status };
      }
      const data = await res.json().catch(() => null);
      if (data && data.status === 'ok') {
        return {
          ok: true,
          models: Array.isArray(data.models) ? data.models.map(String) : [],
          device: data.device ? String(data.device) : null,
          engine: data.engine ? String(data.engine) : null
        };
      }
      return { ok: false, data };
    } catch (err) {
      return { ok: false, error: err, aborted: Boolean(externalSignal?.aborted) };
    }
  }

  function isManagedChildAlive() {
    return Boolean(child && child.exitCode === null && child.signalCode === null && !child.killed && status.managedByApp);
  }

  function getStatus() {
    return {
      state: status.state,
      url: status.url,
      pid: status.pid,
      managedByApp: status.managedByApp,
      models: [...status.models],
      device: status.device,
      lastError: status.lastError,
      recentLogs: [...recentLogs],
      pythonPath: status.pythonPath,
      serverScript: status.serverScript
    };
  }

  function notifyReadyOnce() {
    if (readyNotified) return;
    if (status.state !== 'running' && status.state !== 'external-running') return;
    readyNotified = true;
    if (typeof onReady === 'function') {
      try {
        const result = onReady(getStatus());
        if (result && typeof result.catch === 'function') {
          result.catch((err) => {
            logger?.warn?.('[irodori-manager] onReady callback error:', err?.message || err);
          });
        }
      } catch (err) {
        logger?.warn?.('[irodori-manager] onReady callback error:', err?.message || err);
      }
    }
  }

  function noteHealthCheck(targetUrl, healthRes) {
    if (!healthRes || typeof healthRes !== 'object') return;
    const normalized = normalizeBaseUrl(targetUrl || status.url);
    if (healthRes.ok) {
      const models = Array.isArray(healthRes.models) ? healthRes.models.map(String) : status.models;
      const device = healthRes.device ? String(healthRes.device) : status.device;
      status.url = normalized;
      status.models = models;
      status.device = device;
      status.lastError = null;
      if (isManagedChildAlive() && spawnedUrl === normalized) {
        status.state = 'running';
        notifyReadyOnce();
      } else if (status.state !== 'starting') {
        status.state = 'external-running';
        status.managedByApp = false;
        status.pid = null;
        notifyReadyOnce();
      }
    }
  }

  async function pollUntilReady(targetUrl, proc, abortController, getEarlyFailure, runGen) {
    const deadline = Date.now() + startupTimeoutMs;
    const initialDelay = Math.min(200, pollIntervalMs);

    await sleepAbortable(initialDelay, abortController.signal);

    while (Date.now() <= deadline) {
      if (stopping || stopGeneration !== runGen || abortController.signal.aborted || getEarlyFailure()) {
        return false;
      }
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        return false;
      }

      const probe = await probeHealth(targetUrl, probeTimeoutMs, abortController.signal);
      if (stopping || stopGeneration !== runGen || abortController.signal.aborted || getEarlyFailure()) {
        return false;
      }
      if (probe.ok) {
        status.state = 'running';
        status.models = probe.models;
        status.device = probe.device;
        status.lastError = null;
        status.managedByApp = true;
        status.pid = proc?.pid ?? status.pid;
        logger?.info?.(
          `[irodori-manager] Irodori-TTS ready at ${targetUrl} (pid=${status.pid}, models=${status.models.join(',') || 'none'})`
        );
        notifyReadyOnce();
        return true;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleepAbortable(Math.min(pollIntervalMs, remaining), abortController.signal);
    }

    return false;
  }

  function ensureStarted(voiceCfg = {}) {
    if (startPromise) {
      return startPromise;
    }

    startPromise = (async () => {
      if (stopPromise) {
        await stopPromise;
      }

      const runGen = stopGeneration;
      const runAbort = new AbortController();
      startupAbort = runAbort;
      const isCancelled = () => stopping || stopGeneration !== runGen || runAbort.signal.aborted;

      const targetUrl = normalizeBaseUrl(voiceCfg?.irodoriUrl);
      const paths = resolvePaths(voiceCfg);
      status.url = targetUrl;
      status.pythonPath = paths.pythonPath;
      status.serverScript = paths.serverScript;

      // 1. Always probe /health first so we NEVER spawn a duplicate instance on an active server
      const initialProbe = await probeHealth(targetUrl, probeTimeoutMs, runAbort.signal);
      if (isCancelled()) {
        if (status.state !== 'external-running' && !child) {
          status.state = 'stopped';
          status.managedByApp = false;
          status.pid = null;
        }
        return getStatus();
      }
      if (initialProbe.ok) {
        if (isManagedChildAlive() && spawnedUrl === targetUrl) {
          status.state = 'running';
          status.models = initialProbe.models;
          status.device = initialProbe.device;
          status.lastError = null;
          notifyReadyOnce();
          return getStatus();
        }
        status.state = 'external-running';
        status.managedByApp = false;
        status.pid = null;
        status.models = initialProbe.models;
        status.device = initialProbe.device;
        status.lastError = null;
        logger?.info?.(`[irodori-manager] Existing Irodori-TTS server detected at ${targetUrl}; skipping spawn.`);
        notifyReadyOnce();
        return getStatus();
      }

      // 2. If we already have a live managed child for the same URL (e.g. still loading models), keep waiting on it
      if (isManagedChildAlive() && spawnedUrl === targetUrl) {
        status.state = 'starting';
        status.lastError = null;
        const ready = await pollUntilReady(targetUrl, child, runAbort, () => !isManagedChildAlive(), runGen);
        if (!ready && !isCancelled() && status.state === 'starting') {
          status.state = 'error';
          status.lastError = `等待 Irodori-TTS 服务就绪超时 (${Math.round(startupTimeoutMs / 1000)}s)`;
        }
        return getStatus();
      }

      // 3. Validate URL and local files before spawning
      let host;
      let port;
      try {
        ({ host, port } = parseHostPort(targetUrl));
      } catch (err) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        status.lastError = `无效的 Irodori 服务地址 (${targetUrl})：${err?.message || err}`;
        return getStatus();
      }

      if (!isLoopbackHost(host)) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        status.lastError = `拒绝在非本机回环地址启动本地 Irodori 服务：${host}`;
        logger?.warn?.('[irodori-manager]', status.lastError);
        return getStatus();
      }

      const pathCheck = validateIrodoriLaunchPaths(paths);
      if (!pathCheck.ok) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        status.lastError = pathCheck.message;
        logger?.warn?.('[irodori-manager]', status.lastError);
        return getStatus();
      }

      // Final race guard right before spawning child process
      if (isCancelled()) {
        status.state = 'stopped';
        status.managedByApp = false;
        status.pid = null;
        return getStatus();
      }

      // 4. Spawn local FastAPI server in background
      recentLogs.length = 0;
      lineBuffers.stdout = '';
      lineBuffers.stderr = '';

      stopping = false;
      spawnedUrl = targetUrl;
      status.state = 'starting';
      status.lastError = null;
      status.models = [];
      status.device = null;
      status.managedByApp = true;
      status.pid = null;

      let earlyFailure = false;
      const cwd = dirname(paths.serverScript);
      const preloadModel = String(voiceCfg?.irodoriModel || 'fktn').trim() || 'fktn';
      const rawDefaultSteps = Number(voiceCfg?.irodoriSteps);
      const defaultSteps = Number.isFinite(rawDefaultSteps)
        ? Math.max(4, Math.min(100, Math.round(rawDefaultSteps)))
        : 16;
      const env = {
        ...process.env,
        IRODORI_HOST: host,
        IRODORI_PORT: String(port),
        IRODORI_PARENT_PID: String(process.pid),
        IRODORI_TARGET_SCRIPT: paths.serverScript,
        IRODORI_DISABLE_WATERMARK: process.env.IRODORI_DISABLE_WATERMARK ?? '1',
        IRODORI_MERGE_LORA: process.env.IRODORI_MERGE_LORA ?? '1',
        IRODORI_PRELOAD_MODEL: process.env.IRODORI_PRELOAD_MODEL ?? preloadModel,
        IRODORI_NUM_STEPS: process.env.IRODORI_NUM_STEPS ?? String(defaultSteps),
        PYTHONUTF8: '1',
        PYTHONUNBUFFERED: '1'
      };
      const useWinPythonGuard = process.platform === 'win32' && isPythonLaunchTarget(paths.pythonPath, paths.serverScript);
      const spawnArgs = useWinPythonGuard
        ? ['-c', PYTHON_PARENT_GUARD_BOOTSTRAP]
        : [paths.serverScript];

      let proc;
      try {
        proc = spawn(paths.pythonPath, spawnArgs, {
          windowsHide: true,
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        spawnedUrl = null;
        status.lastError = `无法启动 Irodori-TTS 进程：${err?.message || err}`;
        logger?.warn?.('[irodori-manager]', status.lastError);
        return getStatus();
      }

      child = proc;
      status.pid = proc.pid ?? null;
      logger?.info?.(`[irodori-manager] Spawned Irodori-TTS server (pid=${status.pid}) at ${targetUrl}`);

      proc.stdout?.setEncoding?.('utf8');
      proc.stderr?.setEncoding?.('utf8');
      proc.stdout?.on?.('data', (chunk) => consumeStreamChunk('stdout', chunk));
      proc.stderr?.on?.('data', (chunk) => consumeStreamChunk('stderr', chunk));

      proc.once('error', (err) => {
        earlyFailure = true;
        flushLineBuffers();
        if (child === proc) {
          child = null;
          spawnedUrl = null;
          status.pid = null;
          status.managedByApp = false;
        }
        if (!stopping && stopGeneration === runGen) {
          status.state = 'error';
          status.lastError = `启动 Irodori-TTS 进程出错：${err?.message || err}`;
          logger?.warn?.('[irodori-manager]', status.lastError);
        }
        runAbort.abort();
      });

      proc.once('exit', (code, signal) => {
        earlyFailure = true;
        flushLineBuffers();
        if (child === proc) {
          child = null;
          spawnedUrl = null;
          status.pid = null;
          status.managedByApp = false;
        }
        if (!stopping && stopGeneration === runGen) {
          const tail = recentLogs.length > 0 ? ` — ${recentLogs[recentLogs.length - 1]}` : '';
          status.state = 'error';
          status.lastError = `Irodori-TTS 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail}`;
          logger?.warn?.('[irodori-manager]', status.lastError);
        }
        runAbort.abort();
      });

      const ready = await pollUntilReady(targetUrl, proc, runAbort, () => earlyFailure, runGen);
      if (!ready) {
        if (isCancelled()) {
          status.state = 'stopped';
        } else if (!earlyFailure && status.state === 'starting') {
          status.state = 'error';
          status.lastError = `等待 Irodori-TTS 服务就绪超时 (${Math.round(startupTimeoutMs / 1000)}s)`;
          logger?.warn?.('[irodori-manager]', status.lastError);
        }
      }

      return getStatus();
    })().finally(() => {
      startPromise = null;
    });

    return startPromise;
  }

  function stop() {
    // Always bump stopGeneration & abort in-flight probes immediately to cancel pending spawn races
    stopGeneration += 1;
    startupAbort?.abort();

    if (stopPromise) {
      return stopPromise;
    }

    stopPromise = (async () => {
      // If ensureStarted() was mid-probe (before spawning), let it observe stopGeneration & bail cleanly
      if (!child && startPromise) {
        await Promise.race([startPromise.catch(() => {}), sleepAbortable(1000)]);
      }

      // Never kill an externally started service
      if (!status.managedByApp || !child) {
        if (status.state !== 'external-running' && !child) {
          status.pid = null;
          status.managedByApp = false;
          if (status.state === 'starting') status.state = 'stopped';
        }
        return getStatus();
      }

      stopping = true;
      startupAbort?.abort();

      const proc = child;
      const targetPid = proc.pid;

      const exitWait = new Promise((resolveExit) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          return resolveExit();
        }
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolveExit();
        };
        proc.once('exit', done);
        proc.once('close', done);
      });

      if (process.platform === 'win32' && Number.isInteger(targetPid)) {
        // On Windows, run taskkill /PID /T /F first so the entire process tree (incl. uvicorn/torch workers) dies cleanly
        await runTaskkillTree(targetPid);
        await Promise.race([exitWait, sleepAbortable(2000)]);
        if (proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill(); } catch { /* ignore */ }
          await Promise.race([exitWait, sleepAbortable(500)]);
        }
      } else {
        try {
          proc.kill('SIGTERM');
        } catch {
          // Ignore if already dead
        }
        await Promise.race([exitWait, sleepAbortable(1000)]);
        const stillAlive =
          (proc.exitCode === null && proc.signalCode === null) ||
          (Number.isInteger(targetPid) && isPidAlive(targetPid));
        if (stillAlive) {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          await Promise.race([exitWait, sleepAbortable(2000)]);
        }
      }

      if (child === proc) {
        child = null;
      }
      spawnedUrl = null;
      status.pid = null;
      status.managedByApp = false;
      status.state = 'stopped';
      stopping = false;

      logger?.info?.(`[irodori-manager] Stopped managed Irodori-TTS process (pid=${targetPid ?? 'n/a'})`);
      return getStatus();
    })().finally(() => {
      stopPromise = null;
    });

    return stopPromise;
  }

  return {
    ensureStarted,
    stop,
    getStatus,
    noteHealthCheck,
    resolveDefaultPaths: () => resolveDefaultIrodoriPaths(baseDir)
  };
}
