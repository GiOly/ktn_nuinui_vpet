#!/usr/bin/env python3
"""
Studio-grade silhouette edge defringe, sub-pixel alpha cleanup & 6px interior RGB extension
for all active Fujita Kotone casual VP9-Alpha WebMs and static PNGs.

Eliminates:
  1. Dark charcoal / black premultiply outline crust around hair, sleeves & braids on light wallpapers.
  2. Dusty pale / magenta (#FF00FF) chroma-key spill rim around contours on dark wallpapers.
  3. VP9 yuva420p 4:2:0 DCT black-bleed and Chromium <canvas> bilinear downscale edge darkening
     by extending clean uncontaminated interior/lineart RGB 6px into alpha==0.

Preserves:
  - Kotone's delicate warm-brown anime lineart, fine ahoge tip, sparkles, stars & pink kiss heart.
  - Exact frame count, FPS, BT.709 color tags, dense keyframe caps (250ms core / 500ms ambient),
    and < 52 MB total active WebM cache budget.
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import numpy as np
from PIL import Image
from scipy.ndimage import binary_dilation, distance_transform_edt, gaussian_filter

PROJECT_ROOT = Path(__file__).resolve().parents[2]
ASSETS_DIR = PROJECT_ROOT / "skins" / "casual" / "assets"

CORE_250MS_KEYINT_CLIPS = {
    "dangle",
    "work_thinking",
    "sleep_loop",
    "sleep_start",
    "sleep_wake",
    "walk",
    "walk_left",
    "idle",
    "happy_pat",
    "shy_blush",
    "pout",
    "bounce_dizzy",
    "idle_wave",
    "whisper_1",
    "whisper_2",
}


def clean_silhouette_rgba(rgba: np.ndarray) -> np.ndarray:
    """Apply deterministic sub-pixel alpha cleanup, defringe, and 6px interior RGB extension."""
    rgb = rgba[:, :, :3].astype(np.float32)
    a0 = rgba[:, :, 3].astype(np.float32) / 255.0
    if not np.any(a0 > 0.05):
        return rgba.copy()

    r, g, b = rgb[:, :, 0], rgb[:, :, 1], rgb[:, :, 2]
    luma = (r + g + b) / 3.0
    mag = 0.5 * (r + b) - g

    # Protect intentional vivid pastel-pink props (e.g. kiss heart in idol_wink_kiss)
    vivid_pink_prop = (r >= 210.0) & (g >= 110.0) & (b >= 140.0) & (r > b)

    # Distinguish thick body/hair/cloth regions from fine 1-3px features (ahoge tip, sparkles, stars)
    fg_mid = a0 >= 0.5
    dist_in = distance_transform_edt(fg_mid).astype(np.float32)
    thick_core = dist_in >= 3.2
    near_thick = binary_dilation(thick_core, iterations=4)
    thick_w = gaussian_filter(near_thick.astype(np.float32), sigma=1.0)

    # Local interior brightness reference so intentional dark hair ribbons/shoes aren't treated as black crust
    solid_mask = (a0 >= 0.96).astype(np.float32)
    solid_w = np.maximum(1e-4, gaussian_filter(solid_mask, sigma=3.0))
    local_int_luma = gaussian_filter(luma * solid_mask, sigma=3.0) / solid_w

    outer_rim_raw = (a0 > 0.01) & (dist_in <= 2.4)
    is_dark_crust = outer_rim_raw & (luma < np.minimum(68.0, local_int_luma * 0.45)) & (a0 < 0.985)
    is_mag_crust = outer_rim_raw & (mag > 14.0) & (a0 < 0.985) & (~vivid_pink_prop)
    bad_crust = is_dark_crust | is_mag_crust

    # 1. Continuous sub-pixel alpha refinement (zero binary staircase aliasing!)
    a_smooth = gaussian_filter(a0, sigma=0.55)
    a_work = a0 * (1.0 - 0.65 * thick_w) + a_smooth * (0.65 * thick_w)

    crust_w = gaussian_filter(bad_crust.astype(np.float32), sigma=0.8)
    lo = 0.10 + 0.12 * thick_w + 0.24 * np.clip(crust_w * 1.4, 0.0, 1.0) * thick_w
    hi = np.maximum(lo + 0.35, 0.90 + 0.06 * np.clip(crust_w, 0.0, 1.0))

    t = np.clip((a_work - lo) / (hi - lo), 0.0, 1.0)
    new_a = t * t * (3.0 - 2.0 * t)
    new_a = np.minimum(new_a, np.clip(a0 * 2.5, 0.0, 1.0))
    new_a = np.where(new_a < 0.015, 0.0, new_a)
    new_a = np.where(new_a > 0.985, 1.0, new_a)

    # 2. Clean interior / warm-lineart color donor selection
    new_solid = new_a >= 0.97
    new_dist_in = distance_transform_edt(new_solid).astype(np.float32)
    new_dist_out = distance_transform_edt(new_a < 0.015).astype(np.float32)

    bad_donor = (new_dist_in <= 2.4) & (
        ((mag > 12.0) & (~vivid_pink_prop))
        | (luma < np.minimum(62.0, local_int_luma * 0.42))
        | (a0 < 0.92)
    )
    pure_donor = new_solid & (~bad_donor) & ((~near_thick) | (new_dist_in >= 1.0))
    if not np.any(pure_donor):
        pure_donor = new_solid
    if not np.any(pure_donor):
        return rgba.copy()

    _, idx = distance_transform_edt(~pure_donor, return_indices=True)
    nearest_rgb = rgb[idx[0], idx[1]]

    # Replace RGB cleanly on AA rim, contaminated edge pixels, and a 6px padding halo in alpha==0
    out_rgb = rgb.copy()
    need_clean = (~pure_donor) & ((new_a > 0.0) | (new_dist_out <= 6.5))
    rep_w = np.where(
        (new_a < 0.97) | bad_donor,
        1.0,
        np.clip((1.6 - new_dist_in) / 0.8, 0.0, 1.0),
    )
    rep_w = np.where(need_clean, rep_w, 0.0)
    out_rgb = out_rgb * (1.0 - rep_w[:, :, None]) + nearest_rgb * rep_w[:, :, None]

    # 3. Targeted outer-rim magenta despill (strictly outer 2.2px, protecting purple skirt & pink heart!)
    rim_despill = (new_a > 0.0) & (new_dist_in <= 2.2)
    or_, og, ob = out_rgb[:, :, 0], out_rgb[:, :, 1], out_rgb[:, :, 2]
    o_mag = 0.5 * (or_ + ob) - og
    o_pink_prop = (or_ >= 210.0) & (og >= 110.0) & (ob >= 140.0) & (or_ > ob)
    spill = rim_despill & (o_mag > 9.0) & (og < or_) & (og < ob) & (~o_pink_prop)
    if np.any(spill):
        excess = np.clip(o_mag - 5.0, 0.0, 65.0)
        out_rgb[:, :, 0] = np.where(spill, np.maximum(og, or_ - excess * 0.60), or_)
        out_rgb[:, :, 2] = np.where(spill, np.maximum(og, ob - excess * 0.78), ob)

    # Zero far transparent pixels (> 6.5px outside) so VP9 bitrate stays compact
    out_rgb[new_dist_out > 6.5] = 0.0

    out = np.empty_like(rgba)
    out[:, :, :3] = np.clip(np.round(out_rgb), 0, 255).astype(np.uint8)
    out[:, :, 3] = np.clip(np.round(new_a * 255.0), 0, 255).astype(np.uint8)
    return out


def probe_video(path: Path) -> tuple[int, int, str]:
    raw = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_entries",
            "stream=width,height,r_frame_rate,avg_frame_rate",
            "-of",
            "json",
            str(path),
        ],
        text=True,
    )
    st = json.loads(raw)["streams"][0]
    w, h = int(st["width"]), int(st["height"])
    fps = st.get("avg_frame_rate") or st.get("r_frame_rate") or "24/1"
    if fps in ("0/0", "0"):
        fps = st.get("r_frame_rate") or "24/1"
    return w, h, fps


def decode_all_frames(path: Path, w: int, h: int) -> list[np.ndarray]:
    cmd = [
        "ffmpeg",
        "-v",
        "error",
        "-c:v",
        "libvpx-vp9",
        "-i",
        str(path),
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-",
    ]
    raw = subprocess.check_output(cmd)
    frame_bytes = w * h * 4
    n = len(raw) // frame_bytes
    if n <= 0:
        raise RuntimeError(f"Failed to decode frames from {path}")
    arr = np.frombuffer(raw[: n * frame_bytes], dtype=np.uint8).reshape(n, h, w, 4)
    return [arr[i].copy() for i in range(n)]


def encode_vp9_alpha(
    frames: list[np.ndarray],
    out_path: Path,
    w: int,
    h: int,
    fps: str,
    keyint: int,
    crf: int,
) -> None:
    cmd = [
        "ffmpeg",
        "-y",
        "-v",
        "error",
        "-f",
        "rawvideo",
        "-pix_fmt",
        "rgba",
        "-s",
        f"{w}x{h}",
        "-r",
        fps,
        "-i",
        "-",
        "-c:v",
        "libvpx-vp9",
        "-pix_fmt",
        "yuva420p",
        "-b:v",
        "0",
        "-crf",
        str(crf),
        "-g",
        str(keyint),
        "-keyint_min",
        str(keyint),
        "-auto-alt-ref",
        "0",
        "-lag-in-frames",
        "0",
        "-deadline",
        "good",
        "-cpu-used",
        "2",
        "-row-mt",
        "1",
        "-threads",
        "4",
        "-colorspace",
        "bt709",
        "-color_primaries",
        "bt709",
        "-color_trc",
        "bt709",
        str(out_path),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    try:
        for f in frames:
            proc.stdin.write(f.tobytes())
        proc.stdin.close()
        rc = proc.wait()
        if rc != 0:
            raise RuntimeError(f"ffmpeg VP9 encode failed with rc={rc} for {out_path.name}")
    except Exception:
        proc.kill()
        raise


def process_webm(path: Path, pool: ThreadPoolExecutor, dry_run: bool = False) -> tuple[int, int, float]:
    t0 = time.perf_counter()
    orig_size = path.stat().st_size
    w, h, fps = probe_video(path)
    frames = decode_all_frames(path, w, h)
    cleaned = list(pool.map(clean_silhouette_rgba, frames))

    stem = path.stem
    keyint = 6 if stem in CORE_250MS_KEYINT_CLIPS else 12

    if dry_run:
        return orig_size, orig_size, time.perf_counter() - t0

    with tempfile.TemporaryDirectory(prefix="ktn-edge-", dir=str(path.parent.parent)) as tmp:
        out_tmp = Path(tmp) / path.name
        new_size = orig_size
        for crf in (27, 30, 33):
            encode_vp9_alpha(cleaned, out_tmp, w, h, fps, keyint, crf=crf)
            new_size = out_tmp.stat().st_size
            if new_size <= int(orig_size * 1.02) or new_size <= 900_000:
                break
        os.replace(out_tmp, path)
    return orig_size, new_size, time.perf_counter() - t0


def process_png(path: Path, dry_run: bool = False) -> tuple[int, int]:
    orig_size = path.stat().st_size
    img = Image.open(path).convert("RGBA")
    arr = np.array(img, dtype=np.uint8)
    cleaned = clean_silhouette_rgba(arr)
    if dry_run:
        return orig_size, orig_size
    with tempfile.TemporaryDirectory(prefix="ktn-png-", dir=str(path.parent.parent)) as tmp:
        out_tmp = Path(tmp) / path.name
        Image.fromarray(cleaned, "RGBA").save(out_tmp, format="PNG", optimize=True)
        new_size = out_tmp.stat().st_size
        os.replace(out_tmp, path)
    return orig_size, new_size


def main() -> int:
    parser = argparse.ArgumentParser(description="Clean silhouette edge halos across casual WebMs & PNGs.")
    parser.add_argument("--only", nargs="*", default=None, help="Optional filenames to process (e.g. idle.webm)")
    parser.add_argument("--skip-pngs", action="store_true", help="Skip static PNG assets")
    parser.add_argument("--workers", type=int, default=8, help="Worker threads for frame cleanup")
    parser.add_argument("--jobs", type=int, default=3, help="Concurrent WebM encoding jobs")
    parser.add_argument("--dry-run", action="store_true", help="Process without overwriting files")
    args = parser.parse_args()

    t_all = time.perf_counter()
    only_set = set(args.only) if args.only else None

    webms = sorted(p for p in ASSETS_DIR.glob("*.webm") if only_set is None or p.name in only_set)
    pngs = [] if args.skip_pngs else sorted(p for p in ASSETS_DIR.glob("*.png") if only_set is None or p.name in only_set)

    total_before = 0
    total_after = 0

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as frame_pool:
        def _run_one(item: tuple[int, Path]):
            idx, path = item
            b, a, dt = process_webm(path, frame_pool, dry_run=args.dry_run)
            print(
                f"[{idx:2d}/{len(webms)}] {path.name:24s}  {b/1024:7.1f} KB -> {a/1024:7.1f} KB  ({dt:.1f}s)",
                flush=True,
            )
            return b, a

        with ThreadPoolExecutor(max_workers=max(1, args.jobs)) as job_pool:
            for b, a in job_pool.map(_run_one, enumerate(webms, 1)):
                total_before += b
                total_after += a

    for p in pngs:
        b, a = process_png(p, dry_run=args.dry_run)
        print(f"[PNG]   {p.name:24s}  {b/1024:7.1f} KB -> {a/1024:7.1f} KB", flush=True)

    if webms:
        print(
            f"\n[DONE] Cleaned {len(webms)} WebMs ({total_before/(1024*1024):.2f} MB -> {total_after/(1024*1024):.2f} MB) + {len(pngs)} PNGs in {time.perf_counter()-t_all:.1f}s",
            flush=True,
        )
    return 0


if __name__ == "__main__":
    sys.exit(main())
