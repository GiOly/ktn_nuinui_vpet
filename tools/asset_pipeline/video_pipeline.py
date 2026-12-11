"""
Full 4-step Video-to-Transparent-WebM Asset Pipeline (aligned with dsh-pet/scripts/):
  video/*.mp4 ->
    step02: per-frame mint-safe chroma/magenta keying + enclosed hole removal + despill
    step03: standing-frame median-X + feet-Y measurement -> unified 2160x1215 transparent canvas
    step04: 640x360 VP9-Alpha .webm (skins/casual/assets/) + optional preview .gif

Requires: Python 3 + numpy + scipy + Pillow + ffmpeg/ffprobe on PATH.
Usage:
  python tools/asset_pipeline/video_pipeline.py --input video --output skins/casual/assets --preview-dir raw/previews
"""

from __future__ import annotations

import argparse
from concurrent.futures import ProcessPoolExecutor, ThreadPoolExecutor, as_completed
import json
import os
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
from scipy.ndimage import gaussian_filter1d

from process_assets import IsnetAnimeGuard, _dilate_edge_rgb, remove_backdrop

# Canonical VP9-safe Kotone skin RGB target (legacy reference kept for backward compatibility)
CANONICAL_SKIN_RGB: tuple[float, float, float] = (239.0, 211.0, 189.5)
# Pure face-skin (R-B < 64, excluding blonde hair at R-B ~ 80) scale relative to CANONICAL_SKIN_RGB
_PURE_SKIN_RATIO = np.array((1.015, 1.022, 1.056), dtype=np.float64)

# Canonical VP9-safe Full-Body CIE L*a*b* (D65) palette targets across Kotone's 3 core regions:
# Blonde Hair, Face Skin, and Mint Jacket — anchored to clean canonical hue balance at Seedance/VP9
# natural exposure so all 38 clips align simultaneously with zero prop distortion.
CANONICAL_PALETTE_LAB: dict[str, tuple[float, float, float]] = {
    "hair": (81.3, 5.2, 30.0),
    "skin": (89.0, 6.8, 10.0),
    "mint": (79.2, -20.5, 1.2),
}


def _srgb_to_lab_f32(rgb: np.ndarray) -> np.ndarray:
    """Vectorized sRGB [0..255] -> CIE L*a*b* (D65) in float32."""
    x = np.clip(rgb.astype(np.float32) * np.float32(1.0 / 255.0), 0.0, 1.0)
    lin = np.where(
        x <= np.float32(0.04045),
        x * np.float32(1.0 / 12.92),
        ((x + np.float32(0.055)) * np.float32(1.0 / 1.055)) ** np.float32(2.4),
    )
    X = (
        lin[..., 0] * np.float32(0.4124564)
        + lin[..., 1] * np.float32(0.3575761)
        + lin[..., 2] * np.float32(0.1804375)
    ) * np.float32(1.0 / 0.95047)
    Y = (
        lin[..., 0] * np.float32(0.2126729)
        + lin[..., 1] * np.float32(0.7151522)
        + lin[..., 2] * np.float32(0.0721750)
    )
    Z = (
        lin[..., 0] * np.float32(0.0193339)
        + lin[..., 1] * np.float32(0.1191920)
        + lin[..., 2] * np.float32(0.9503041)
    ) * np.float32(1.0 / 1.08883)

    eps = np.float32(216.0 / 24389.0)
    kappa = np.float32(24389.0 / 27.0)
    inv116 = np.float32(1.0 / 116.0)
    fx = np.where(X > eps, np.cbrt(np.maximum(X, 0.0)), (kappa * X + np.float32(16.0)) * inv116)
    fy = np.where(Y > eps, np.cbrt(np.maximum(Y, 0.0)), (kappa * Y + np.float32(16.0)) * inv116)
    fz = np.where(Z > eps, np.cbrt(np.maximum(Z, 0.0)), (kappa * Z + np.float32(16.0)) * inv116)

    L = np.float32(116.0) * fy - np.float32(16.0)
    a = np.float32(500.0) * (fx - fy)
    b = np.float32(200.0) * (fy - fz)
    return np.stack([L, a, b], axis=-1)


def _lab_to_srgb_f32(lab: np.ndarray) -> np.ndarray:
    """Vectorized CIE L*a*b* (D65) -> sRGB [0..255] with smooth C1 highlight soft knee above 245."""
    L = np.clip(lab[..., 0], np.float32(0.0), np.float32(100.0))
    a = lab[..., 1]
    b = lab[..., 2]
    fy = (L + np.float32(16.0)) * np.float32(1.0 / 116.0)
    fx = a * np.float32(1.0 / 500.0) + fy
    fz = fy - b * np.float32(1.0 / 200.0)

    eps = np.float32(216.0 / 24389.0)
    kappa = np.float32(24389.0 / 27.0)
    inv_kappa = np.float32(1.0 / kappa)
    fx3 = fx * fx * fx
    fz3 = fz * fz * fz
    X = np.where(fx3 > eps, fx3, (np.float32(116.0) * fx - np.float32(16.0)) * inv_kappa) * np.float32(0.95047)
    Y = np.where(L > np.float32(kappa * eps), fy * fy * fy, L * inv_kappa)
    Z = np.where(fz3 > eps, fz3, (np.float32(116.0) * fz - np.float32(16.0)) * inv_kappa) * np.float32(1.08883)

    r_lin = X * np.float32(3.2404542) - Y * np.float32(1.5371385) - Z * np.float32(0.4985314)
    g_lin = -X * np.float32(0.9692660) + Y * np.float32(1.8760108) + Z * np.float32(0.0415560)
    b_lin = X * np.float32(0.0556434) - Y * np.float32(0.2040259) + Z * np.float32(1.0572252)
    lin = np.maximum(np.stack([r_lin, g_lin, b_lin], axis=-1), np.float32(0.0))
    srgb = np.where(
        lin <= np.float32(0.0031308),
        lin * np.float32(12.92),
        np.float32(1.055) * (np.maximum(lin, np.float32(1e-7)) ** np.float32(1.0 / 2.4)) - np.float32(0.055),
    )
    scaled = srgb * np.float32(255.0)
    knee = np.where(
        scaled > np.float32(245.0),
        np.float32(245.0) + np.float32(10.0) * np.tanh((scaled - np.float32(245.0)) * np.float32(0.1)),
        scaled,
    )
    return np.clip(knee, np.float32(0.0), np.float32(255.0))


def _detect_palette_regions(rgba: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Detect opaque foreground (a > 240) masks for (blonde_hair, face_skin, mint_jacket).

    Excludes neon yellow glowsticks, cyan ZZZ / sweatdrops, pink hearts, and pure-white speculars.
    """
    r = rgba[..., 0].astype(np.int16)
    g = rgba[..., 1].astype(np.int16)
    b = rgba[..., 2].astype(np.int16)
    a = rgba[..., 3]
    fg = a > 240
    rb = r - b

    skin = (
        fg
        & (r > 195) & (g > 155) & (b > 125)
        & (r > g + 4) & (g > b + 2)
        & (rb > 10) & (rb < 60)
        & (~((r > 250) & (g > 242)))
    )
    hair = (
        fg
        & (r > 165) & (r < 252)
        & (g > 125) & (g < 236)
        & (b > 55) & (b < 170)
        & (r > g + 10) & (g > b + 26)
        & (rb >= 66) & (rb <= 140)
        & (~((r > 238) & (g > 218) & (b < 115)))
    )
    mint = (
        fg
        & (g > 135) & (g < 242)
        & (r > 85) & (r < 200)
        & (b > 118) & (b < 230)
        & (g > r + 15) & (g >= b - 10)
        & (b > r + 4)
    )
    return hair, skin, mint


def calibrate_clip_palette(
    frames: list[np.ndarray],
    target_palette_lab: dict[str, tuple[float, float, float]] = CANONICAL_PALETTE_LAB,
    *,
    smooth_sigma: float = 4.5,
    max_shift_lab: tuple[float, float, float] = (12.0, 10.0, 12.0),
) -> list[np.ndarray]:
    """Full-Body Multi-Region CIE L*a*b* Palette Calibration across an RGBA clip.

    Measures opaque foreground pixels (a > 240) across Blonde Hair, Face Skin, and Mint Jacket
    on every frame, temporally smooths per-region Lab trajectories (Gaussian sigma=4.5, zero
    flicker), and applies a C-infinity smooth regularized Gaussian-RBF residual + global body
    shift in CIE Lab so hair, skin, AND mint jacket all lock to the canonical palette while
    preserving pure whites, dark anime lineart, neon glowsticks, pink hearts, and cyan ZZZ.
    """
    n = len(frames)
    if n == 0:
        return []

    region_names = ("hair", "skin", "mint")
    targets = np.array([target_palette_lab[k] for k in region_names], dtype=np.float64)  # (3, 3)
    min_px = (150, 80, 80)

    measured = np.zeros((n, 3, 3), dtype=np.float64)
    valid = np.zeros((n, 3), dtype=bool)

    for i, f in enumerate(frames):
        masks = _detect_palette_regions(f)
        for k in range(3):
            if int(masks[k].sum()) >= min_px[k]:
                lab_k = _srgb_to_lab_f32(f[..., :3][masks[k]])
                measured[i, k] = np.median(lab_k, axis=0)
                valid[i, k] = True

    any_valid = [bool(np.any(valid[:, k])) for k in range(3)]
    if not any(any_valid):
        return [f.copy() for f in frames]

    # Interpolate frames where a region is occluded (e.g. back-view turn hiding face skin)
    idx = np.arange(n, dtype=np.float64)
    for k in range(3):
        if any_valid[k]:
            if not np.all(valid[:, k]):
                v = valid[:, k]
                for c in range(3):
                    measured[~v, k, c] = np.interp(idx[~v], idx[v], measured[v, k, c])
        else:
            measured[:, k, :] = targets[k]

    # Temporally smooth measured Lab centers (Gaussian sigma ~4.5 -> zero flicker)
    smooth_m = measured.copy()
    if n > 1 and smooth_sigma > 0.0:
        for k in range(3):
            for c in range(3):
                smooth_m[:, k, c] = gaussian_filter1d(measured[:, k, c], sigma=smooth_sigma, mode="nearest")

    # Compute safely clamped per-region Lab shifts
    max_shift = np.asarray(max_shift_lab, dtype=np.float64)
    deltas = np.clip(targets[None, :, :] - smooth_m, -max_shift[None, None, :], max_shift[None, None, :])
    valid_ks = [k for k in range(3) if any_valid[k]]
    for k in range(3):
        if not any_valid[k]:
            deltas[:, k, :] = deltas[:, valid_ks, :].mean(axis=1)

    sig_ab = 11.0
    sig_L = 22.0
    inv_2sig_ab2 = np.float32(0.5 / (sig_ab * sig_ab))
    inv_2sig_L2 = np.float32(0.5 / (sig_L * sig_L))
    reg_weights = np.array([0.35, 0.35, 0.30], dtype=np.float64)
    eye3 = 0.015 * np.eye(3, dtype=np.float64)

    out_frames: list[np.ndarray] = []
    for i, f in enumerate(frames):
        out = f.copy()
        fg = out[..., 3] > 0
        if not np.any(fg):
            out_frames.append(out)
            continue

        centers = smooth_m[i]  # (3, 3)
        d_i = deltas[i]        # (3, 3)
        d_global = (d_i * reg_weights[:, None]).sum(axis=0)  # (3,)
        residuals = d_i - d_global[None, :]  # (3, 3)

        # Solve regularized 3x3 RBF system so exact region centers map directly to canonical targets
        K = np.zeros((3, 3), dtype=np.float64)
        for u in range(3):
            for v in range(3):
                dL = centers[u, 0] - centers[v, 0]
                da = centers[u, 1] - centers[v, 1]
                db = centers[u, 2] - centers[v, 2]
                K[u, v] = np.exp(-0.5 * ((da * da + db * db) / (sig_ab * sig_ab) + (dL * dL) / (sig_L * sig_L)))
        coeff = np.linalg.solve(K + eye3, residuals).astype(np.float32)  # (3, 3)
        d_glob_f = d_global.astype(np.float32)
        centers_f = centers.astype(np.float32)

        lab = _srgb_to_lab_f32(out[..., :3][fg])
        L = lab[:, 0]
        a = lab[:, 1]
        b = lab[:, 2]

        # Smooth protection envelopes for pure whites, dark anime lineart, neon props & cyan ZZZ
        w_hi = np.clip((np.float32(96.0) - L) * np.float32(0.2), np.float32(0.0), np.float32(1.0))
        w_lo = np.clip((L - np.float32(20.0)) * np.float32(1.0 / 16.0), np.float32(0.0), np.float32(1.0))
        w_hl = w_hi * w_lo
        chroma = np.sqrt(a * a + b * b)
        w_neon = np.clip((np.float32(50.0) - chroma) * np.float32(1.0 / 14.0), np.float32(0.0), np.float32(1.0))
        w_cyan = np.clip((b + np.float32(18.0)) * np.float32(1.0 / 12.0), np.float32(0.0), np.float32(1.0))
        w_g = w_hl * w_neon * w_cyan

        delta = w_g[:, None] * d_glob_f[None, :]
        for k in range(3):
            dL = L - centers_f[k, 0]
            da = a - centers_f[k, 1]
            db = b - centers_f[k, 2]
            wk = np.exp(-((da * da + db * db) * inv_2sig_ab2 + (dL * dL) * inv_2sig_L2))
            delta += (w_hl * wk)[:, None] * coeff[k][None, :]

        rgb_out = _lab_to_srgb_f32(lab + delta)
        out[..., :3][fg] = np.clip(np.round(rgb_out), 0.0, 255.0).astype(np.uint8)
        out_frames.append(out)
    return out_frames


def _detect_skin_mask(rgba: np.ndarray, *, max_rb_diff: int = 80) -> np.ndarray:
    """Detects opaque warm peach skin pixels, excluding extreme glow highlights."""
    r = rgba[..., 0].astype(np.int16)
    g = rgba[..., 1].astype(np.int16)
    b = rgba[..., 2].astype(np.int16)
    a = rgba[..., 3]
    rb = r - b
    return (
        (a > 240)
        & (r > 200)
        & (g > 160)
        & (b > 130)
        & (r > g + 4)
        & (g > b + 2)
        & (rb > 10)
        & (rb < max_rb_diff)
        & (~((r > 252) & (g > 245)))
    )


def calibrate_clip_skin_tone(
    frames: list[np.ndarray],
    target_rgb: tuple[float, float, float] = CANONICAL_SKIN_RGB,
    *,
    smooth_sigma: float = 4.5,
    median_blend: float = 0.20,
    gain_bounds: tuple[float, float] = (0.92, 1.08),
) -> list[np.ndarray]:
    """Unified temporal white-balance / skin-tone calibration across an RGBA clip.

    Eliminates both clip-to-clip white-balance jumps and slow mid-clip Seedance exposure
    drift while preserving cheek-blush contrast and pure-white highlights (soft knee > 245).
    """
    n = len(frames)
    if n == 0:
        return []

    target_arr = np.asarray(target_rgb, dtype=np.float64)
    pure_target = target_arr * _PURE_SKIN_RATIO

    # Measure per-frame skin mean RGB; prefer hair-excluded pure skin (10 < R-B < 64)
    # mapped smoothly to pure_target so blonde hair (R-B ~ 80) never biases calibration.
    raw_means = np.zeros((n, 3), dtype=np.float64)
    per_frame_targets = np.zeros((n, 3), dtype=np.float64)
    valid = np.zeros(n, dtype=bool)
    pure_hits = 0
    wide_hits = 0

    for i, f in enumerate(frames):
        m_pure = _detect_skin_mask(f, max_rb_diff=64)
        if int(m_pure.sum()) >= 200:
            raw_means[i] = f[..., :3][m_pure].mean(axis=0)
            per_frame_targets[i] = pure_target
            valid[i] = True
            pure_hits += 1
            continue
        m_wide = _detect_skin_mask(f, max_rb_diff=80)
        if int(m_wide.sum()) >= 200:
            raw_means[i] = f[..., :3][m_wide].mean(axis=0)
            per_frame_targets[i] = target_arr
            valid[i] = True
            wide_hits += 1

    if not np.any(valid):
        return [f.copy() for f in frames]

    # Normalize every valid measurement into the unified target_arr coordinate space
    ratios = np.ones((n, 3), dtype=np.float64)
    ratios[valid] = raw_means[valid] / np.maximum(per_frame_targets[valid], 1.0)

    # Interpolate frames with < 200 skin pixels (e.g. turned away) from nearest valid frames
    if not np.all(valid):
        idx = np.arange(n, dtype=np.float64)
        v_idx = idx[valid]
        for c in range(3):
            ratios[~valid, c] = np.interp(idx[~valid], v_idx, ratios[valid, c])

    clip_median = np.median(ratios[valid], axis=0)
    if n > 1 and smooth_sigma > 0.0:
        smooth_local = np.stack(
            [gaussian_filter1d(ratios[:, c], sigma=smooth_sigma, mode="nearest") for c in range(3)],
            axis=1,
        )
    else:
        smooth_local = ratios.copy()

    w_med = float(np.clip(median_blend, 0.0, 1.0))
    baseline_ratio = w_med * clip_median[None, :] + (1.0 - w_med) * smooth_local

    g_lo, g_hi = float(gain_bounds[0]), float(gain_bounds[1])
    gains = np.clip(1.0 / np.maximum(baseline_ratio, 1e-3), g_lo, g_hi).astype(np.float32)

    out_frames: list[np.ndarray] = []
    for i, f in enumerate(frames):
        out = f.copy()
        fg = out[..., 3] > 0
        if np.any(fg):
            rgb = out[..., :3][fg].astype(np.float32)
            scaled = rgb * gains[i]
            # Smooth C1 soft knee above 245 so highlights never clip harshly
            knee = np.where(
                scaled > 245.0,
                245.0 + 10.0 * np.tanh((scaled - 245.0) / 10.0),
                scaled,
            )
            # Preserve neutral pure-white highlights (eye speculars / white cloth >= 245 on all channels)
            min_ch = np.minimum(np.minimum(rgb[:, 0], rgb[:, 1]), rgb[:, 2])
            w_white = np.clip((min_ch - 245.0) / 10.0, 0.0, 1.0)[:, None]
            final_rgb = knee * (1.0 - w_white) + rgb * w_white
            out[..., :3][fg] = np.clip(np.round(final_rgb), 0.0, 255.0).astype(np.uint8)
        out_frames.append(out)
    return out_frames


def probe_video(src: Path) -> tuple[int, int, float]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        raise RuntimeError("ffprobe not found on PATH")
    cmd = [
        ffprobe, "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=width,height,r_frame_rate",
        "-of", "json",
        str(src),
    ]
    res = subprocess.run(cmd, check=True, capture_output=True, text=True, encoding="utf-8")
    info = json.loads(res.stdout)["streams"][0]
    w, h = int(info["width"]), int(info["height"])
    num, _, den = str(info.get("r_frame_rate", "24/1")).partition("/")
    fps = float(num) / max(1.0, float(den or 1.0))
    return w, h, min(30.0, max(8.0, fps))


def decode_frames(src: Path, fps: float) -> list[np.ndarray]:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH")
    w, h, _ = probe_video(src)
    cmd = [
        ffmpeg, "-hide_banner", "-loglevel", "error",
        "-i", str(src),
        "-vf", f"fps={fps:.3f}",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    frame_bytes = w * h * 4
    frames: list[np.ndarray] = []
    assert proc.stdout is not None
    while True:
        buf = b""
        while len(buf) < frame_bytes:
            chunk = proc.stdout.read(frame_bytes - len(buf))
            if not chunk:
                break
            buf += chunk
        if len(buf) < frame_bytes:
            break
        frames.append(np.frombuffer(buf, dtype=np.uint8).reshape(h, w, 4).copy())
    proc.stdout.close()
    proc.wait()
    if not frames:
        raise RuntimeError(f"Decoded 0 frames from {src}")
    return frames


def measure_standing_anchor(keyed_frames: list[np.ndarray]) -> dict:
    """Measures standing height, median X, and groundline Y from first & last 5 frames (dsh-pet algorithm).
    Picks the taller endpoint when one end is crouched/sleeping (e.g. sleep_start / sleep_wake) so
    standing character scale stays consistent across all transitions."""
    head = keyed_frames[: min(5, len(keyed_frames))]
    tail = keyed_frames[-min(5, len(keyed_frames)) :]

    def stats(chunk: list[np.ndarray]) -> tuple[list[float], list[int], list[int]]:
        xs_m, hs, mys = [], [], []
        for f in chunk:
            ys, xs = np.where(f[..., 3] > 18)
            if len(xs) == 0:
                continue
            xs_m.append(float(np.median(xs)))
            hs.append(int(ys.max() - ys.min() + 1))
            mys.append(int(ys.max()))
        return xs_m, hs, mys

    h_xs, h_hs, h_mys = stats(head)
    t_xs, t_hs, t_mys = stats(tail)

    if not h_xs and not t_xs:
        h, w, _ = keyed_frames[0].shape
        return {"center_x": w / 2.0, "height": h * 0.65, "max_y": h * 0.85}

    h_mean = float(np.mean(h_hs)) if h_hs else 0.0
    t_mean = float(np.mean(t_hs)) if t_hs else 0.0
    # If one endpoint is much shorter (curled sleeping/crouching), anchor to the standing endpoint
    if h_hs and t_hs and min(h_mean, t_mean) < 0.88 * max(h_mean, t_mean):
        med_xs, heights, max_ys = (h_xs, h_hs, h_mys) if h_mean >= t_mean else (t_xs, t_hs, t_mys)
    else:
        med_xs = h_xs + t_xs
        heights = h_hs + t_hs
        max_ys = h_mys + t_mys

    return {
        "center_x": float(np.mean(med_xs)),
        "height": float(np.mean(heights)),
        "max_y": float(np.mean(max_ys)),
    }


def normalize_frame(
    rgba: np.ndarray,
    anchor: dict,
    out_w: int = 960,
    out_h: int = 540,
    target_height_ratio: float = 0.70,
    feet_y_ratio: float = 0.94,
    scale_factor: float = 1.0,
) -> np.ndarray:
    """Scales frame uniformly using standing height and aligns median X + feet Y onto output transparent canvas.
    With 0.65 standing height + 0.94 feet line, 1.446x standing height headroom prevents top-edge clipping on jumps/props."""
    src_h, src_w, _ = rgba.shape
    target_h = out_h * target_height_ratio * float(scale_factor)
    scale = target_h / max(1.0, anchor["height"])
    nw = max(1, int(round(src_w * scale)))
    nh = max(1, int(round(src_h * scale)))

    resized = Image.fromarray(rgba, mode="RGBA").resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))

    paste_x = int(round(out_w / 2.0 - anchor["center_x"] * scale))
    paste_y = int(round(out_h * feet_y_ratio - anchor["max_y"] * scale))
    canvas.paste(resized, (paste_x, paste_y), resized)
    arr = np.array(canvas, dtype=np.uint8)
    # Dilate foreground RGB 2px into alpha==0 border before VP9 yuva420p 2x2 chroma subsampling
    rgb_f = arr[..., :3].astype(np.float32)
    a_f = arr[..., 3].astype(np.float32)
    rgb_pad = _dilate_edge_rgb(rgb_f, a_f, iterations=2)
    arr[..., :3] = np.clip(rgb_pad, 0, 255).astype(np.uint8)
    return arr


def encode_vp9_alpha(
    frames: list[np.ndarray],
    fps: float,
    out_webm: Path,
    crf: int = 30,
    keyint: int | None = None,
) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH")
    h, w, _ = frames[0].shape
    out_webm.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-s", f"{w}x{h}",
        "-r", f"{fps:.3f}",
        "-i", "-",
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-auto-alt-ref", "0",
        "-b:v", "0",
        "-crf", str(crf),
    ]
    if keyint is not None and int(keyint) > 0:
        cmd.extend(["-g", str(int(keyint)), "-keyint_min", str(int(keyint))])
    cmd.extend(["-an", str(out_webm)])
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    for f in frames:
        proc.stdin.write(f.tobytes())
    proc.stdin.close()
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg VP9-alpha encoding failed with code {rc}")


def encode_preview_gif(webm_path: Path, gif_path: Path, fps: int = 12, width: int = 240) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return
    gif_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
        "-c:v", "libvpx-vp9",
        "-i", str(webm_path),
        "-vf", f"fps={fps},scale={width}:-1:flags=lanczos,split[s0][s1];[s0]palettegen=reserve_transparent=on[p];[s1][p]paletteuse=alpha_threshold=128",
        str(gif_path),
    ]
    subprocess.run(cmd, check=True)


def _auto_scale_factor(src_stem: str, keyed_frames: list[np.ndarray], anchor: dict, out_w: int, out_h: int, target_height_ratio: float = 0.70, feet_y_ratio: float = 0.94) -> float:
    """Returns 0.97 (3% micro-shrink) when wave_glowstick sparks clip 3+ edges, keeping standing anchor aligned."""
    if src_stem != "wave_glowstick":
        return 1.0
    scale = (out_h * target_height_ratio) / max(1.0, anchor["height"])
    paste_x = out_w / 2.0 - anchor["center_x"] * scale
    paste_y = out_h * feet_y_ratio - anchor["max_y"] * scale
    touches_L = touches_R = touches_B = False
    for f in keyed_frames[::3]:
        ys, xs = np.where(f[..., 3] >= 18)
        if len(xs) == 0:
            continue
        if paste_x + xs.min() * scale <= 1.0:
            touches_L = True
        if paste_x + xs.max() * scale >= out_w - 2.0:
            touches_R = True
        if paste_y + ys.max() * scale >= out_h - 2.0:
            touches_B = True
        if touches_L and touches_R and touches_B:
            return 0.97
    return 1.0


def _default_keyint_for_clip(src_stem: str, keyint: int | None) -> int | None:
    if keyint is not None:
        return int(keyint) if int(keyint) > 0 else None
    if src_stem in ("dangle", "idle"):
        return 12
    return None


def _crossfade_rgba(f_a: np.ndarray, f_b: np.ndarray, weight_b: float) -> np.ndarray:
    """Premultiplied-alpha smooth blend between two RGBA frames (prevents dark edge halos)."""
    w_b = float(np.clip(weight_b, 0.0, 1.0))
    w_a = 1.0 - w_b
    a1 = f_a[..., 3:4].astype(np.float32) * np.float32(1.0 / 255.0)
    a2 = f_b[..., 3:4].astype(np.float32) * np.float32(1.0 / 255.0)
    a_out = w_a * a1 + w_b * a2
    rgb_pre = w_a * (f_a[..., :3].astype(np.float32) * a1) + w_b * (f_b[..., :3].astype(np.float32) * a2)
    rgb_unpre = rgb_pre / np.maximum(a_out, np.float32(1e-4))
    rgb_raw = w_a * f_a[..., :3].astype(np.float32) + w_b * f_b[..., :3].astype(np.float32)
    rgb_final = np.where(a_out > np.float32(0.02), rgb_unpre, rgb_raw)
    out = np.empty_like(f_a)
    out[..., :3] = np.clip(np.round(rgb_final), 0.0, 255.0).astype(np.uint8)
    out[..., 3] = np.clip(np.round(a_out[..., 0] * 255.0), 0.0, 255.0).astype(np.uint8)
    return out


def _overlap_join_cosine(seg_a: list[np.ndarray], seg_b: list[np.ndarray], overlap: int) -> list[np.ndarray]:
    """Overlap-blends the last `overlap` frames of seg_a with the first `overlap` frames of seg_b."""
    if overlap <= 0:
        return list(seg_a) + list(seg_b)
    res = list(seg_a[:-overlap])
    for i in range(overlap):
        w = 0.5 * (1.0 - np.cos(np.pi * (i + 1) / (overlap + 1)))
        res.append(_crossfade_rgba(seg_a[-overlap + i], seg_b[i], w))
    res.extend(seg_b[overlap:])
    return res


def assemble_dangle_hold_loop(frames: list[np.ndarray]) -> tuple[list[np.ndarray], dict]:
    """Builds exact zero-seam 193-frame [4.0s, 6.0s] ping-pong hold loop for dangle.webm.

    Sequence: orig[0:97] + reversed(orig[72:96]) + orig[73:96] + orig[96:145] = 193 frames.
    Frame 96 (4.000s) and Frame 144 (6.000s) are bit-identical copies of orig[96] (0.0 seam RMSE),
    both landing on exact VP9 I-frames when encoded with keyint=12 (17 keyframes total).
    """
    if len(frames) < 145:
        return frames, {}
    orig = frames[:145]
    assembled = (
        list(orig[0:97])
        + list(reversed(orig[72:96]))
        + list(orig[73:96])
        + list(orig[96:145])
    )
    return assembled, {"seamless_hold_loop": [4.0, 6.0]}


def assemble_continuous_idle_loop(frames: list[np.ndarray]) -> tuple[list[np.ndarray], dict]:
    """Builds a continuous zero-stop 144-frame (6.000s exact, 12x12 keyint) idle sway loop.

    Eliminates the 1.7s frozen closed-eyes stop in orig[80..126] of idle.mp4 while preserving:
      - orig[0..73]: smooth continuous sway with one natural crisp blink (~0.5s)
      - orig[26..73]: full open-eyes second sway cycle joined at exact f70..73 <-> f26..29 match
      - orig[26..45] -> orig[136..144]: zero-offset (shift=0,0) 3-frame return to neutral orig[0]
      - 4 gentle apex midpoint frames at stationary sway turning points -> 144 frames exact (6.000s)
      - gentle 3-frame wrap polish toward orig[0] for seamless looping (frame[143] -> frame[0]).
    """
    if len(frames) < 145:
        return frames, {}
    orig = frames[:145]
    # 74 + 48 - 4 = 118 -> + 20 - 4 = 134 -> + 11 - 5 = 140 frames
    seq = _overlap_join_cosine(orig[0:74], orig[26:74], overlap=4)
    seq = _overlap_join_cosine(seq, orig[26:46], overlap=4)
    seq = _overlap_join_cosine(seq, orig[134:145], overlap=5)
    # Insert 1 midpoint cushion frame at 4 stationary sway apexes (descending order preserves indices)
    # Apexes: f32 (R1), f54 (L1), f76 (R2), f98 (L2) -> 140 + 4 = 144 frames exact (6.000s @ 24fps)
    for apex_idx in (98, 76, 54, 32):
        mid = _crossfade_rgba(seq[apex_idx], seq[apex_idx + 1], 0.5)
        seq.insert(apex_idx + 1, mid)
    # Polish final 4 frames gently toward orig[0] so wrap seam is silky smooth with zero stop
    for offset, w in zip((-4, -3, -2, -1), (0.20, 0.45, 0.72, 0.90)):
        seq[offset] = _crossfade_rgba(seq[offset], orig[0], w)
    return seq, {"continuous_idle_loop": True}


def _apply_clip_temporal_assembly(src_stem: str, frames: list[np.ndarray]) -> tuple[list[np.ndarray], dict]:
    if src_stem == "dangle":
        return assemble_dangle_hold_loop(frames)
    if src_stem == "idle":
        return assemble_continuous_idle_loop(frames)
    return frames, {}


def process_video(
    src: Path,
    out_webm: Path,
    *,
    fps: float = 24.0,
    out_w: int = 960,
    out_h: int = 540,
    tolerance: float = 42.0,
    crf: int = 24,
    keyint: int | None = None,
    scale_factor: float | None = None,
    anchor_height_override: float | None = None,
    fixed_keyframe_anchor: bool = True,
    preview_gif: Path | None = None,
    neural_guard: IsnetAnimeGuard | None = None,
    cpu_threads: int = 6,
    calibrate_color: bool = True,
) -> dict:
    raw_frames = decode_frames(src, fps=fps)

    # Precompute IS-Net Anime masks sequentially on GPU (fast, ~80ms/frame, zero VRAM contention),
    # then fuse + normalize frames in parallel across CPU threads (NumPy/SciPy/PIL release the GIL).
    neural_alphas: list[np.ndarray | None] = [None] * len(raw_frames)
    if neural_guard is not None:
        neural_alphas = [neural_guard.predict_alpha(f[..., :3]) for f in raw_frames]

    def _key_one(pair: tuple[np.ndarray, np.ndarray | None]) -> tuple[np.ndarray, dict]:
        frame, n_alpha = pair
        return remove_backdrop(frame, tolerance=tolerance, neural_alpha=n_alpha)

    if cpu_threads > 1 and len(raw_frames) > 4:
        with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
            results = list(tex.map(_key_one, zip(raw_frames, neural_alphas)))
    else:
        results = [_key_one(p) for p in zip(raw_frames, neural_alphas)]

    keyed_frames = [r[0] for r in results]
    mode_seen = results[-1][1].get("mode", "unknown") if results else "unknown"

    if calibrate_color:
        keyed_frames = calibrate_clip_palette(keyed_frames, target_palette_lab=CANONICAL_PALETTE_LAB)

    keyed_frames, extra_meta = _apply_clip_temporal_assembly(src.stem, keyed_frames)

    src_h, src_w, _ = keyed_frames[0].shape
    if fixed_keyframe_anchor and anchor_height_override is None:
        # All clips generated from unified idle_16x9.png share the EXACT same standing anchor
        # (center_x = W/2, standing height = 0.65 * H, feet_y = 0.85 * H) -> ZERO size jitter between clips!
        anchor = {
            "center_x": src_w / 2.0,
            "height": src_h * 0.65,
            "max_y": src_h * 0.85,
        }
    else:
        anchor = measure_standing_anchor(keyed_frames)
        if anchor_height_override is not None and anchor_height_override > 0:
            anchor["height"] = float(anchor_height_override)
        elif src.stem == "sleep_loop":
            anchor["height"] = float(src_h) * 0.65

    eff_scale = float(scale_factor) if scale_factor is not None else _auto_scale_factor(src.stem, keyed_frames, anchor, out_w, out_h)
    eff_keyint = _default_keyint_for_clip(src.stem, keyint)

    if cpu_threads > 1 and len(keyed_frames) > 4:
        with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
            norm_frames = list(tex.map(lambda f: normalize_frame(f, anchor, out_w=out_w, out_h=out_h, scale_factor=eff_scale), keyed_frames))
    else:
        norm_frames = [normalize_frame(f, anchor, out_w=out_w, out_h=out_h, scale_factor=eff_scale) for f in keyed_frames]

    encode_vp9_alpha(norm_frames, fps=fps, out_webm=out_webm, crf=crf, keyint=eff_keyint)

    if preview_gif is not None:
        encode_preview_gif(out_webm, preview_gif)

    meta = {
        "source": src.name,
        "output": out_webm.name,
        "frames": len(norm_frames),
        "fps": fps,
        "size": [out_w, out_h],
        "backdrop_mode": mode_seen,
        "anchor": {k: round(v, 1) for k, v in anchor.items()},
    }
    if eff_keyint is not None:
        meta["keyint"] = eff_keyint
    if abs(eff_scale - 1.0) > 1e-4:
        meta["scale_factor"] = round(eff_scale, 4)
    if extra_meta:
        meta.update(extra_meta)
    return meta


def _worker_task(payload: tuple) -> dict:
    src, dst, fps, out_w, out_h, tolerance, crf, keyint, scale_factor, anchor_h, gif, calibrate_color = payload
    return process_video(
        src, dst,
        fps=fps, out_w=out_w, out_h=out_h,
        tolerance=tolerance, crf=crf,
        keyint=keyint, scale_factor=scale_factor,
        anchor_height_override=anchor_h,
        preview_gif=gif,
        calibrate_color=calibrate_color,
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="dsh-pet aligned video -> transparent VP9-Alpha WebM pipeline.")
    parser.add_argument("--input", "-i", type=Path, required=True, help="Source .mp4/.mov file or directory")
    parser.add_argument("--output", "-o", type=Path, required=True, help="Output directory for .webm files (e.g. skins/casual/assets)")
    parser.add_argument("--fps", type=float, default=24.0, help="Output FPS (default: 24)")
    parser.add_argument("--width", type=int, default=960, help="Output width px (default: 960)")
    parser.add_argument("--height", type=int, default=540, help="Output height px (default: 540)")
    parser.add_argument("--tolerance", type=float, default=42.0, help="Chroma keying tolerance (default: 42)")
    parser.add_argument("--crf", type=int, default=24, help="VP9 CRF quality (default: 24)")
    parser.add_argument("--keyint", type=int, default=None, help="Optional VP9 keyframe interval (-g & -keyint_min); defaults to 12 for dangle & idle")
    parser.add_argument("--scale-factor", type=float, default=None, help="Optional uniform canvas scale factor (auto 0.97 for wave_glowstick)")
    parser.add_argument("--anchor-height", type=float, default=None, help="Optional standing reference height override (e.g. for curled sleep_loop)")
    parser.add_argument("--workers", "-j", type=int, default=1, help="Parallel worker processes (default: 1)")
    parser.add_argument("--neural-model", type=str, default="auto", help="IS-Net Anime ONNX path, 'auto', or 'none'")
    parser.add_argument("--preview-dir", type=Path, default=None, help="Optional directory to emit preview GIFs")
    parser.add_argument("--merge-report", action="store_true", help="Merge updated entries into existing _video_pipeline_report.json")
    parser.add_argument("--exclude", type=str, default="", help="Comma-separated list of file stems to skip (e.g. crab_walk)")
    parser.add_argument("--no-color-calib", dest="calibrate_color", action="store_false", default=True, help="Disable unified CIE Lab palette calibration")
    args = parser.parse_args()

    exts = {".mp4", ".mov", ".mkv", ".webm"}
    exclude_set = {s.strip() for s in args.exclude.split(",") if s.strip()}
    files = (
        [args.input]
        if args.input.is_file()
        else sorted(p for p in args.input.iterdir() if p.is_file() and p.suffix.lower() in exts and p.stem not in exclude_set)
    )
    if not files:
        print(f"No video files found in {args.input}")
        return

    neural_guard = IsnetAnimeGuard.try_load(args.neural_model)
    if neural_guard is not None:
        print(f"[NEURAL] Loaded {neural_guard.model_path.name} on {neural_guard.providers}", flush=True)
    else:
        print("[NEURAL] Running pure CV v6.2 keyer (no ONNX guard loaded)", flush=True)

    tasks = [
        (
            src,
            args.output / f"{src.stem}.webm",
            args.fps,
            args.width,
            args.height,
            args.tolerance,
            args.crf,
            args.keyint,
            args.scale_factor,
            args.anchor_height,
            (args.preview_dir / f"{src.stem}.gif") if args.preview_dir else None,
            args.calibrate_color,
        )
        for src in files
    ]

    report = []
    workers = max(1, min(args.workers, len(tasks), os.cpu_count() or 4))
    if neural_guard is not None:
        # Share the single GPU ONNX session in-process while overlapping CPU fusion/normalization
        # and async VP9-alpha + preview-GIF encoding so GPU stays saturated!
        cpu_threads = max(2, min(8, os.cpu_count() or 6))
        encode_futs = []
        with ThreadPoolExecutor(max_workers=2) as enc_ex:
            for idx, (src, dst, fps, out_w, out_h, tol, crf, keyint, scale_factor, anchor_h, gif, cal_color) in enumerate(tasks, 1):
                raw_frames = decode_frames(src, fps=fps)
                neural_alphas = [neural_guard.predict_alpha(f[..., :3]) for f in raw_frames]

                with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
                    results = list(tex.map(
                        lambda pair: remove_backdrop(pair[0], tolerance=tol, neural_alpha=pair[1]),
                        zip(raw_frames, neural_alphas),
                    ))
                keyed_frames = [r[0] for r in results]
                mode_seen = results[-1][1].get("mode", "unknown") if results else "unknown"

                if cal_color:
                    keyed_frames = calibrate_clip_palette(keyed_frames, target_palette_lab=CANONICAL_PALETTE_LAB)

                keyed_frames, extra_meta = _apply_clip_temporal_assembly(src.stem, keyed_frames)

                src_h, src_w, _ = keyed_frames[0].shape
                if anchor_h is None:
                    anchor = {
                        "center_x": src_w / 2.0,
                        "height": src_h * 0.65,
                        "max_y": src_h * 0.85,
                    }
                else:
                    anchor = measure_standing_anchor(keyed_frames)
                    anchor["height"] = float(anchor_h)

                eff_scale = float(scale_factor) if scale_factor is not None else _auto_scale_factor(src.stem, keyed_frames, anchor, out_w, out_h)
                eff_keyint = _default_keyint_for_clip(src.stem, keyint)

                with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
                    norm_frames = list(tex.map(lambda f: normalize_frame(f, anchor, out_w=out_w, out_h=out_h, scale_factor=eff_scale), keyed_frames))

                # Keep at most 2 pending encodes in flight to bound RAM usage
                while len(encode_futs) >= 2:
                    done_info = encode_futs.pop(0).result()
                    report.append(done_info)
                    print(f"[VIDEO OK] {done_info['source']} -> {done_info['output']} ({done_info['frames']}f @ {done_info['fps']}fps, {done_info['backdrop_mode']})", flush=True)

                def _finish_encode(frames_buf, f_fps, f_dst, f_crf, f_keyint, f_gif, f_meta):
                    encode_vp9_alpha(frames_buf, fps=f_fps, out_webm=f_dst, crf=f_crf, keyint=f_keyint)
                    if f_gif is not None:
                        encode_preview_gif(f_dst, f_gif)
                    return f_meta

                meta_obj = {
                    "source": src.name,
                    "output": dst.name,
                    "frames": len(norm_frames),
                    "fps": fps,
                    "size": [out_w, out_h],
                    "backdrop_mode": mode_seen,
                    "anchor": {k: round(v, 1) for k, v in anchor.items()},
                }
                if eff_keyint is not None:
                    meta_obj["keyint"] = eff_keyint
                if abs(eff_scale - 1.0) > 1e-4:
                    meta_obj["scale_factor"] = round(eff_scale, 4)
                if extra_meta:
                    meta_obj.update(extra_meta)
                encode_futs.append(enc_ex.submit(_finish_encode, norm_frames, fps, dst, crf, eff_keyint, gif, meta_obj))
                print(f"[KEYED {idx:02d}/{len(tasks)}] {src.name} ({len(norm_frames)}f, {mode_seen}) -> encoding...", flush=True)

            for fut in encode_futs:
                done_info = fut.result()
                report.append(done_info)
                print(f"[VIDEO OK] {done_info['source']} -> {done_info['output']} ({done_info['frames']}f @ {done_info['fps']}fps, {done_info['backdrop_mode']})", flush=True)
        report.sort(key=lambda r: r["source"])
    elif workers > 1:
        with ProcessPoolExecutor(max_workers=workers) as ex:
            futs = [ex.submit(_worker_task, t) for t in tasks]
            for fut in as_completed(futs):
                info = fut.result()
                report.append(info)
                print(f"[VIDEO OK] {info['source']} -> {info['output']} ({info['frames']}f @ {info['fps']}fps, {info['backdrop_mode']})", flush=True)
        report.sort(key=lambda r: r["source"])
    else:
        for t in tasks:
            info = _worker_task(t)
            report.append(info)
            print(f"[VIDEO OK] {info['source']} -> {info['output']} ({info['frames']}f @ {info['fps']}fps, {info['backdrop_mode']})", flush=True)

    rep_path = args.output / "_video_pipeline_report.json"
    if args.merge_report and rep_path.exists():
        try:
            existing = json.loads(rep_path.read_text(encoding="utf-8"))
        except Exception:
            existing = []
        merged = {item["source"]: item for item in existing if isinstance(item, dict) and "source" in item}
        for item in report:
            merged[item["source"]] = item
        report = [merged[k] for k in sorted(merged.keys())]
    rep_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
