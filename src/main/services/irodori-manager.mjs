/**
 * Local Irodori-TTS v5 FastAPI process lifecycle manager.
 *
 * Responsibilities:
 *   - Auto-detect sibling `../Gakumas/Irodori-TTS/.venv/Scripts/python.exe` and
 *     `../Gakumas/tools/irodori_tts/server_fastapi.py` (overridable by env vars or user config).
 *   - Non-blocking background startup with re-entrancy deduplication (`ensureStarted`).
 *   - Probe `GET {irodoriUrl}/health` first: if already online (`status === 'ok'`), mark
 *     `external-running` and NEVER spawn a duplicate instance (protects ~2.3 GB VRAM).
 *   - Capture the latest 40 lines of stdout/stderr for diagnostics.
 *   - Gracefully stop & clean up the child process tree on quit ONLY when `managedByApp === true`
 *     (never kill an externally started server).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

export const DEFAULT_IRODORI_URL = 'http://127.0.0.1:5000';
const DEFAULT_PROBE_TIMEOUT_MS = 1500;
const DEFAULT_POLL_INTERVAL_MS = 1500;
const DEFAULT_STARTUP_TIMEOUT_MS = 90_000;
const MAX_RECENT_LOG_LINES = 40;

const PYTHON_PARENT_GUARD_BOOTSTRAP = [
  'import ctypes, os, runpy, sys, threading',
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
  '            os._exit(0)',
  '        try:',
  '            res = k32.WaitForSingleObject(h, 0xFFFFFFFF)',
  '        finally:',
  '            k32.CloseHandle(h)',
  '        if res == 0:',
  '            os._exit(0)',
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
  const host = parsed.hostname || '127.0.0.1';
  const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  return { host, port };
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
    const cleaned = String(line || '').replace(/\r$/, '').trimEnd();
    if (!cleaned) return;
    const entry = streamName === 'stderr' ? `[stderr] ${cleaned}` : cleaned;
    recentLogs.push(entry);
    if (recentLogs.length > MAX_RECENT_LOG_LINES) {
      recentLogs.splice(0, recentLogs.length - MAX_RECENT_LOG_LINES);
    }
  }

  function consumeStreamChunk(streamName, chunk) {
    const text = String(chunk || '');
    const combined = lineBuffers[streamName] + text;
    const parts = combined.split('\n');
    lineBuffers[streamName] = parts.pop() ?? '';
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

  async function probeHealth(url, timeoutMs = probeTimeoutMs) {
    try {
      const res = await fetch(`${url}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(timeoutMs)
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
      return { ok: false, error: err };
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

  async function pollUntilReady(targetUrl, proc, abortController, getEarlyFailure) {
    const deadline = Date.now() + startupTimeoutMs;
    const initialDelay = Math.min(200, pollIntervalMs);

    await sleepAbortable(initialDelay, abortController.signal);

    while (Date.now() <= deadline) {
      if (stopping || abortController.signal.aborted || getEarlyFailure()) {
        return false;
      }
      if (proc && (proc.exitCode !== null || proc.signalCode !== null)) {
        return false;
      }

      const probe = await probeHealth(targetUrl, probeTimeoutMs);
      if (stopping || abortController.signal.aborted || getEarlyFailure()) {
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

      const targetUrl = normalizeBaseUrl(voiceCfg?.irodoriUrl);
      const paths = resolvePaths(voiceCfg);
      status.url = targetUrl;
      status.pythonPath = paths.pythonPath;
      status.serverScript = paths.serverScript;

      // 1. Always probe /health first so we NEVER spawn a duplicate instance on an active server
      const initialProbe = await probeHealth(targetUrl, probeTimeoutMs);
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
        const abortController = new AbortController();
        startupAbort = abortController;
        const ready = await pollUntilReady(targetUrl, child, abortController, () => !isManagedChildAlive());
        if (!ready && !stopping && status.state === 'starting') {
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

      if (!paths.pythonExists) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        status.lastError = `未找到本地 Python 环境：${paths.pythonPath}`;
        logger?.warn?.('[irodori-manager]', status.lastError);
        return getStatus();
      }

      if (!paths.serverScriptExists) {
        status.state = 'error';
        status.managedByApp = false;
        status.pid = null;
        status.lastError = `未找到 Irodori 服务端脚本：${paths.serverScript}`;
        logger?.warn?.('[irodori-manager]', status.lastError);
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

      const abortController = new AbortController();
      startupAbort = abortController;

      let earlyFailure = false;
      const cwd = dirname(paths.serverScript);
      const env = {
        ...process.env,
        IRODORI_HOST: host,
        IRODORI_PORT: String(port),
        IRODORI_PARENT_PID: String(process.pid),
        IRODORI_TARGET_SCRIPT: paths.serverScript,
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
        if (!stopping) {
          status.state = 'error';
          status.lastError = `启动 Irodori-TTS 进程出错：${err?.message || err}`;
          logger?.warn?.('[irodori-manager]', status.lastError);
        }
        abortController.abort();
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
        if (!stopping) {
          const tail = recentLogs.length > 0 ? ` — ${recentLogs[recentLogs.length - 1]}` : '';
          status.state = 'error';
          status.lastError = `Irodori-TTS 进程意外退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})${tail}`;
          logger?.warn?.('[irodori-manager]', status.lastError);
        }
        abortController.abort();
      });

      const ready = await pollUntilReady(targetUrl, proc, abortController, () => earlyFailure);
      if (!ready) {
        if (stopping) {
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
    if (stopPromise) {
      return stopPromise;
    }

    stopPromise = (async () => {
      // Never kill an externally started service
      if (!status.managedByApp || !child) {
        startupAbort?.abort();
        if (status.state !== 'external-running' && !child) {
          status.pid = null;
          status.managedByApp = false;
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

      // Step 1: graceful kill attempt
      try {
        proc.kill();
      } catch {
        // Ignore if already dead
      }

      await Promise.race([exitWait, sleepAbortable(1000)]);

      // Step 2: if still alive, force-kill entire process tree (Windows taskkill /PID /T /F)
      const stillAlive =
        (proc.exitCode === null && proc.signalCode === null) ||
        (Number.isInteger(targetPid) && isPidAlive(targetPid));

      if (stillAlive && Number.isInteger(targetPid)) {
        if (process.platform === 'win32') {
          await runTaskkillTree(targetPid);
        } else {
          try {
            proc.kill('SIGKILL');
          } catch {
            // Ignore
          }
        }
        await Promise.race([exitWait, sleepAbortable(2000)]);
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
