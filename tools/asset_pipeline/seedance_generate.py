"""
Volcengine Ark Seedance 2.5 concurrent batch video generator + auto transparent WebM packer.

Uses Ark async video generation API:
  POST {base_url}/contents/generations/tasks
  GET  {base_url}/contents/generations/tasks/{task_id}

Features:
  - Locks `first_frame` + `last_frame` via base64 Data URIs (`ratio: "adaptive"`)
  - Concurrent generation (`--concurrency 4`) with automatic retry on transient errors
  - Resumable (`--skip-existing` enabled by default; skips already generated mp4/webm)
  - `--auto-pack` runs chroma-keying + normalization + 640x360 VP9-Alpha `.webm` + preview `.gif`
"""

from __future__ import annotations

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor, as_completed
import json
import os
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

from prepare_keyframes import build_keyframe
from video_pipeline import process_video

DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3"
DEFAULT_MODEL = "doubao-seedance-2-0-mini-260615"
PRINT_LOCK = threading.Lock()

# Approximate Volcengine Ark video token rates (CNY / 1M tokens, no-video-input I2V)
MODEL_CNY_PER_M_TOKENS = {
    "doubao-seedance-2-0-mini": 23.0,
    "doubao-seedance-2-0-fast": 37.0,
    "doubao-seedance-2-0": 46.0,
    "doubao-seedance-2-5-flash": 46.0,
    "doubao-seedance-2-5": 70.0,
    "doubao-seedance-1-5-pro": 8.0,
}

RESOLUTION_DIMS = {
    "480p": (854, 480),
    "720p": (1280, 720),
    "1080p": (1920, 1080),
}


def estimate_cost_cny(model: str, resolution: str, total_seconds: int, fps: int = 24) -> tuple[int, float]:
    w, h = RESOLUTION_DIMS.get(resolution, (1280, 720))
    est_tokens = int(round((w * h * fps * total_seconds) / 1024.0))
    rate = 23.0
    m_low = model.lower()
    for prefix, r in sorted(MODEL_CNY_PER_M_TOKENS.items(), key=lambda kv: -len(kv[0])):
        if prefix in m_low:
            rate = r
            break
    return est_tokens, (est_tokens / 1_000_000.0) * rate


def log(msg: str) -> None:
    with PRINT_LOCK:
        print(msg, flush=True)


def encode_png_data_uri(path: Path) -> str:
    b64 = base64.b64encode(path.read_bytes()).decode("ascii")
    return f"data:image/png;base64,{b64}"


def http_json(url: str, *, method: str = "GET", api_key: str, payload: dict | None = None, timeout: int = 60) -> dict:
    data = json.dumps(payload, ensure_ascii=False).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {api_key}",
            "Content-Type": "application/json",
            "Accept": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"Ark HTTP {e.code} on {method} {url}: {err_body}") from e


def download_file(url: str, dest: Path, timeout: int = 180) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(".part")
    req = urllib.request.Request(url, headers={"User-Agent": "ktn-nuinui-vpet/0.2"})
    with urllib.request.urlopen(req, timeout=timeout) as resp, tmp.open("wb") as out:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out.write(chunk)
    tmp.replace(dest)


def extract_video_url(task_resp: dict) -> str | None:
    content = task_resp.get("content")
    if isinstance(content, dict) and content.get("video_url"):
        return content["video_url"]
    if isinstance(content, list):
        for item in content:
            if isinstance(item, dict):
                if item.get("video_url"):
                    return item["video_url"]
                v = item.get("video")
                if isinstance(v, dict) and v.get("url"):
                    return v["url"]
    if task_resp.get("video_url"):
        return task_resp["video_url"]
    return None


def ensure_keyframes(assets_dir: Path, kf_dir: Path, backdrop: str, needed: set[str]) -> dict[str, Path]:
    paths: dict[str, Path] = {}
    for name in sorted(needed):
        kf_path = kf_dir / f"{name}_16x9.png"
        if not kf_path.exists():
            src = assets_dir / f"{name}.png"
            if not src.exists():
                raise FileNotFoundError(f"Anchor pose PNG not found: {src}")
            head_ratio = 0.34 if name == "sleep_loop" else 0.20
            build_keyframe(src, kf_path, head_y_ratio=head_ratio, feet_y_ratio=0.85, backdrop=backdrop)
            log(f"[KEYFRAME] Built {kf_path}")
        paths[name] = kf_path
    return paths


def build_task_payload(
    *,
    model: str,
    prompt_text: str,
    first_frame_uri: str,
    last_frame_uri: str,
    duration: int,
    resolution: str,
    watermark: bool,
) -> dict:
    return {
        "model": model,
        "content": [
            {"type": "text", "text": prompt_text},
            {"type": "image_url", "image_url": {"url": first_frame_uri}, "role": "first_frame"},
            {"type": "image_url", "image_url": {"url": last_frame_uri}, "role": "last_frame"},
        ],
        "ratio": "adaptive",
        "duration": duration,
        "resolution": resolution,
        "generate_audio": False,
        "watermark": watermark,
    }


def submit_and_wait(
    *,
    base_url: str,
    api_key: str,
    payload: dict,
    action_id: str,
    poll_sec: float = 6.0,
    max_wait_sec: float = 600.0,
) -> str:
    tasks_url = f"{base_url.rstrip('/')}/contents/generations/tasks"
    created = http_json(tasks_url, method="POST", api_key=api_key, payload=payload)
    task_id = created.get("id") or created.get("task_id")
    if not task_id:
        raise RuntimeError(f"Unexpected Ark response (no task id): {created}")
    log(f"[SUBMIT] {action_id} -> {task_id}")

    deadline = time.time() + max_wait_sec
    status_url = f"{tasks_url}/{task_id}"
    while time.time() < deadline:
        time.sleep(poll_sec)
        info = http_json(status_url, method="GET", api_key=api_key)
        status = str(info.get("status", "")).lower()
        if status in {"succeeded", "completed", "success"}:
            video_url = extract_video_url(info)
            if not video_url:
                raise RuntimeError(f"Task {task_id} succeeded but no video_url found: {info}")
            return video_url
        if status in {"failed", "cancelled", "expired", "error"}:
            raise RuntimeError(f"Task {task_id} {status}: {info.get('error') or info}")

    raise TimeoutError(f"Task {task_id} timed out after {max_wait_sec}s")


def run_one(act: dict, idx: int, total: int, args, prefix: str, kf_paths: dict[str, Path], kf_uris: dict[str, str]) -> dict:
    act_id = act["id"]
    mp4_path = args.video_dir / f"{act_id}.mp4"
    webm_path = args.assets_dir / f"{act_id}.webm"

    if mp4_path.exists() and not args.overwrite and not args.dry_run:
        if args.auto_pack and not webm_path.exists():
            info = process_video(mp4_path, webm_path, preview_gif=args.preview_dir / f"{act_id}.gif")
            log(f"[{idx}/{total}] [PACKED EXISTING] {act_id} -> {webm_path.name} ({info['frames']}f)")
        else:
            log(f"[{idx}/{total}] [SKIP] {act_id} (already done)")
        return {"id": act_id, "status": "skipped"}

    backdrop_hint = "纯品红幕布（#FF00FF）" if args.backdrop == "magenta" else "纯绿幕布（#00FF00）"
    full_prompt = f"{prefix}\n背景严格为{backdrop_hint}。\n动作要求：{act['prompt']}"
    payload = build_task_payload(
        model=args.model,
        prompt_text=full_prompt,
        first_frame_uri=kf_uris[act.get("firstFrame", "idle")],
        last_frame_uri=kf_uris[act.get("lastFrame", "idle")],
        duration=int(act.get("duration", 6)),
        resolution=args.resolution,
        watermark=bool(args.watermark),
    )

    if args.dry_run:
        log(f"[DRY-RUN {idx}/{total}] {act_id} ({payload['duration']}s, {act.get('firstFrame')}->{act.get('lastFrame')})")
        return {"id": act_id, "status": "dry-run"}

    last_err = None
    for attempt in range(1, args.retries + 1):
        try:
            video_url = submit_and_wait(
                base_url=args.base_url,
                api_key=args.api_key,
                payload=payload,
                action_id=act_id,
            )
            download_file(video_url, mp4_path)
            if args.auto_pack:
                info = process_video(mp4_path, webm_path, preview_gif=args.preview_dir / f"{act_id}.gif")
                log(f"[{idx}/{total}] [DONE] {act_id} -> {webm_path.name} ({info['frames']}f, {info['backdrop_mode']})")
            else:
                log(f"[{idx}/{total}] [SAVED] {mp4_path.name}")
            return {"id": act_id, "status": "ok"}
        except Exception as err:
            last_err = err
            if "ModelNotOpen" in str(err) or "401" in str(err):
                raise
            if attempt < args.retries:
                wait = 4 * attempt
                log(f"[RETRY {attempt}/{args.retries}] {act_id} failed ({err}); retrying in {wait}s...")
                time.sleep(wait)

    log(f"[{idx}/{total}] [FAILED] {act_id}: {last_err}")
    return {"id": act_id, "status": "failed", "error": str(last_err)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Concurrent batch Kotone video generator via Volcengine Ark Seedance 2.0 mini.")
    parser.add_argument("--catalog", type=Path, default=Path("tools/asset_pipeline/kotone_actions.json"))
    parser.add_argument("--assets-dir", type=Path, default=Path("skins/casual/assets"))
    parser.add_argument("--keyframes-dir", type=Path, default=Path("raw/seedance_keyframes"))
    parser.add_argument("--video-dir", type=Path, default=Path("video"))
    parser.add_argument("--backdrop", choices=["magenta", "green"], default="magenta")
    parser.add_argument("--base-url", type=str, default=os.environ.get("ARK_BASE_URL", DEFAULT_BASE_URL))
    parser.add_argument("--model", type=str, default=os.environ.get("ARK_SEEDANCE_MODEL", DEFAULT_MODEL))
    parser.add_argument("--api-key", type=str, default=os.environ.get("ARK_API_KEY", ""))
    parser.add_argument("--resolution", type=str, default="480p", choices=["480p", "720p", "1080p"])
    parser.add_argument("--only", type=str, default="")
    parser.add_argument("--overwrite", action="store_true")
    parser.add_argument("--watermark", action="store_true")
    parser.add_argument("--auto-pack", action="store_true")
    parser.add_argument("--concurrency", type=int, default=4, help="Concurrent Ark tasks (default: 4)")
    parser.add_argument("--retries", type=int, default=2, help="Retries per failed action (default: 2)")
    parser.add_argument("--preview-dir", type=Path, default=Path("raw/previews"))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    catalog = json.loads(args.catalog.read_text(encoding="utf-8"))
    prefix = catalog.get("globalPrefix", "")
    all_actions = catalog.get("actions", [])

    if args.only:
        wanted = {x.strip() for x in args.only.split(",") if x.strip()}
        actions = [a for a in all_actions if a["id"] in wanted]
    else:
        actions = all_actions

    if not actions:
        log("No actions selected.")
        return

    needed_kfs = {a.get("firstFrame", "idle") for a in actions} | {a.get("lastFrame", "idle") for a in actions}
    kf_paths = ensure_keyframes(args.assets_dir, args.keyframes_dir, args.backdrop, needed_kfs)

    if not args.dry_run and not args.api_key:
        print("ERROR: ARK_API_KEY is not set.", file=sys.stderr)
        sys.exit(2)

    kf_uris = {name: encode_png_data_uri(p) for name, p in kf_paths.items()}
    args.video_dir.mkdir(parents=True, exist_ok=True)

    pending_actions = [
        a for a in actions
        if args.overwrite or args.dry_run or not (args.video_dir / f"{a['id']}.mp4").exists()
    ]
    total_sec = sum(int(a.get("duration", 6)) for a in pending_actions)
    est_tokens, est_cny = estimate_cost_cny(args.model, args.resolution, total_sec)

    workers = max(1, min(8, args.concurrency))
    log(
        f"Starting Seedance batch: {len(actions)} selected ({len(pending_actions)} to generate, {total_sec}s total), "
        f"model={args.model}, resolution={args.resolution}, concurrency={workers}"
    )
    log(f"Estimated Ark cost: ~{est_tokens:,} tokens (~¥{est_cny:.2f} CNY)")

    results = []
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [
            ex.submit(run_one, act, i + 1, len(actions), args, prefix, kf_paths, kf_uris)
            for i, act in enumerate(actions)
        ]
        for fut in as_completed(futs):
            results.append(fut.result())

    ok_cnt = sum(1 for r in results if r["status"] in {"ok", "skipped", "dry-run"})
    fail_list = [r for r in results if r["status"] == "failed"]
    log(f"\nBatch finished: {ok_cnt}/{len(results)} ok, {len(fail_list)} failed.")
    if fail_list:
        for f in fail_list:
            log(f"  FAILED: {f['id']} -> {f['error']}")
        sys.exit(1)


if __name__ == "__main__":
    main()
