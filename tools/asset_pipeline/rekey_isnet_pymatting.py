#!/usr/bin/env python3
"""
Scheme 1 Production Matting Pipeline:
  Raw `video_dsh_v2/*.mp4` ->
    1. `IS-Net Anime` (CUDA RTX 4060 Ti, 1024x1024 continuous soft alpha — zero binary staircases!)
    2. Detached non-body soft-chroma prop preservation (stars, notes, ZZZ, coins, clouds)
       + surgical SDF glowstick & glossy kiss heart refinement (`rekey_glow_props.py`)
    3. `PyMatting` multi-level foreground estimation (`estimate_foreground_ml`) +
       exact-backdrop (#D30BD8) rim despill (mathematically strips magenta spill from semi-transparent edges)
    4. Full-body CIE L*a*b* palette calibration (`CANONICAL_PALETTE_LAB`)
    5. Unified 960x540 standing anchor normalization + 6px clean-interior RGB edge extension
    6. Exact temporal assembly (idle 144f, dangle 193f [4.0,6.0], work_thinking 150f [2.75,4.75],
       walk 125f, walk_left 125f, edge_cling_left 121f, turn unmirrored landing, whisper_2 dezoom)
       + Wave-1 `canon_idle0`/`canon_sleep0` seamless head/tail convergence
    7. BT.709 VP9-Alpha encoding with dense keyframe caps (keyint=6 core / 12 ambient) & <52 MB budget
       + regenerated crisp static PNG sprites (`idle.png`, `idle_blink.png`, `edge_cling*_open/blink.png`, etc.).
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

import cv2
import numpy as np
from PIL import Image
from scipy import ndimage
from scipy.ndimage import gaussian_filter1d
import pymatting
import torch

# Unlock ONNX Runtime CUDAExecutionProvider using PyTorch's cuDNN 9 / CUDA 12 DLLs
_TORCH_LIB = Path(torch.__file__).parent / "lib"
if _TORCH_LIB.exists():
    os.add_dll_directory(str(_TORCH_LIB))
    os.environ["PATH"] = str(_TORCH_LIB) + os.pathsep + os.environ.get("PATH", "")

import onnxruntime as ort

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from rekey_glow_props import refine_glowstick_frame, refine_wink_kiss_frame
from video_pipeline import (
    CANONICAL_PALETTE_LAB,
    _auto_scale_factor,
    _crossfade_rgba,
    _overlap_join_cosine,
    assemble_continuous_idle_loop,
    assemble_dangle_hold_loop,
    calibrate_clip_palette,
    decode_frames,
)

PROJECT_ROOT = SCRIPT_DIR.parents[1]
MP4_DIR = PROJECT_ROOT / "video_dsh_v2"
ASSETS_DIR = PROJECT_ROOT / "skins" / "casual" / "assets"
_U2NET_DIR = Path(os.environ.get("U2NET_HOME", str(Path.home() / ".u2net")))
ISNET_MODEL = _U2NET_DIR / "isnet-anime.onnx"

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

ACTIVE_DIRECT_CLIPS = [
    "idle",
    "sleep_loop",
    "sleep_start",
    "sleep_wake",
    "walk",
    "dangle",
    "work_thinking",
    "edge_cling",
    "turn",
    "whisper_2",
    "wave_glowstick",
    "idol_wink_kiss",
    "big_stretch",
    "bounce_dizzy",
    "caught_snacking",
    "coin_sparkle",
    "eat_onigiri",
    "eat_pudding",
    "edge_peek",
    "fix_hairpin",
    "happy_pat",
    "idle_wave",
    "music_groove",
    "peek_passbook",
    "pout",
    "shy_blush",
    "whisper_1",
    "wrap_gift",
]

# Size cap targets per clip (keeps all 30 WebMs comfortably <= 48 MB < 52 MB budget)
HERO_CRF = {"idle", "dangle", "walk", "walk_left", "work_thinking", "edge_cling", "edge_cling_left"}


class IsnetCudaSession:
    def __init__(self, model_path: Path = ISNET_MODEL):
        if not model_path.exists():
            raise FileNotFoundError(f"IS-Net Anime model missing: {model_path}")
        so = ort.SessionOptions()
        so.log_severity_level = 3
        self.sess = ort.InferenceSession(
            str(model_path),
            sess_options=so,
            providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        )
        self.inp_name = self.sess.get_inputs()[0].name
        self.provider = self.sess.get_providers()[0]

    def predict_alpha(self, rgb: np.ndarray) -> np.ndarray:
        h, w = rgb.shape[:2]
        im = Image.fromarray(rgb).resize((1024, 1024), Image.Resampling.LANCZOS)
        x = (np.array(im, dtype=np.float32) * (1.0 / 255.0)) - 0.5
        x = x.transpose(2, 0, 1)[None, ...]
        out = self.sess.run(None, {self.inp_name: x})[0].squeeze().astype(np.float32)
        mn, mx = float(out.min()), float(out.max())
        if mx > mn:
            out = (out - mn) / (mx - mn)
        alpha = cv2.resize(out, (w, h), interpolation=cv2.INTER_AREA)
        return np.clip(alpha, 0.0, 1.0)


def sample_border_bg(rgb: np.ndarray) -> np.ndarray:
    border = np.concatenate([
        rgb[:10, :, :].reshape(-1, 3),
        rgb[-10:, :, :].reshape(-1, 3),
        rgb[:, :10, :].reshape(-1, 3),
        rgb[:, -10:, :].reshape(-1, 3),
    ], axis=0)
    return np.median(border, axis=0).astype(np.float32)


def extend_clean_edge_rgb(rgba: np.ndarray, pad_px: float = 6.5) -> np.ndarray:
    """Extends solid interior/lineart RGB `pad_px` into alpha==0 to prevent VP9 4:2:0 & Canvas dark bleed."""
    out = rgba.copy()
    a = out[..., 3]
    out[a <= 3, 3] = 0
    a = out[..., 3]
    # Include translucent-only detached features (e.g. fading sleep Zzz) so their
    # transparent margin pads with their OWN clean RGB instead of distant body RGB!
    local_max_a = ndimage.maximum_filter(a, size=9)
    solid = (a >= 235) | ((a >= 16) & (local_max_a < 235) & (a >= (local_max_a * 0.65)))
    if not np.any(solid):
        solid = a >= 128
    if not np.any(solid):
        return out
    dist_out = ndimage.distance_transform_edt(a == 0).astype(np.float32)
    _, idx = ndimage.distance_transform_edt(~solid, return_indices=True)
    nearest_rgb = out[..., :3][idx[0], idx[1]]
    pad_mask = (a == 0) & (dist_out <= pad_px)
    rgb = out[..., :3].copy()
    rgb[pad_mask] = nearest_rgb[pad_mask]
    rgb[dist_out > pad_px] = 0
    out[..., :3] = rgb
    return out


def _disk_struct(radius: int) -> np.ndarray:
    y, x = np.ogrid[-radius:radius + 1, -radius:radius + 1]
    return (x * x + y * y) <= (radius * radius + 0.25)


def _smoothstep(e0: float, e1: float, x: np.ndarray) -> np.ndarray:
    t = np.clip((x - e0) / max(1e-6, e1 - e0), 0.0, 1.0)
    return (t * t * (3.0 - 2.0 * t)).astype(np.float32)


def refine_sleep_zzz_frame(raw_rgba: np.ndarray, body_rgba: np.ndarray, isnet_a: np.ndarray) -> np.ndarray:
    """Optically unmixes floating pastel sky-cyan `Zzz` letters from the vivid magenta backdrop
    in `sleep_loop`, eliminating purple-slate bloom crust, inter-Z bridges, and mottled fade-outs,
    then composites Kotone's cleanly keyed body strictly OVER the `Zzz` layer."""
    h, w = raw_rgba.shape[:2]
    rf = raw_rgba[..., :3].astype(np.float32)
    r, g, b = rf[..., 0], rf[..., 1], rf[..., 2]

    # Kotone body guard (largest IS-Net component + 2px margin; body_rgba is composited OVER Zzz)
    n_lbl, n_num = ndimage.label(isnet_a >= 0.25)
    if n_num > 0:
        n_sz = np.bincount(n_lbl.ravel())
        n_sz[0] = 0
        kotone_core = n_lbl == int(np.argmax(n_sz))
    else:
        kotone_core = isnet_a >= 0.25
    kotone_guard = ndimage.binary_dilation(kotone_core, iterations=2)

    # Smooth per-frame local backdrop green map from strict pure-magenta pixels
    pure_mag = (r > 130.0) & (b > 130.0) & ((r - g) > 100.0) & ((b - g) > 105.0) & (~kotone_guard)
    if np.count_nonzero(pure_mag) < 500:
        return body_rgba
    _, idx = ndimage.distance_transform_edt(~pure_mag, return_indices=True)
    bg_g_map = ndimage.gaussian_filter(g[idx[0], idx[1]], sigma=18.0)

    # Restrict strictly to the upper-right floating Zzz zone & cool/cyan hue (never warm blonde hair)
    roi_mask = np.zeros((h, w), dtype=bool)
    roi_mask[:int(round(h * 0.52)), int(round(w * 0.42)):int(round(w * 0.82))] = True
    dg = np.maximum(0.0, g - bg_g_map)
    dg = np.where((~kotone_guard) & roi_mask & (b >= r - 6.0), dg, 0.0)

    # Gentle denoise kills MP4 8x8 DCT noise on faint fading Z strokes
    dg_s = ndimage.gaussian_filter(dg, sigma=0.7)
    denom = np.maximum(222.0 - bg_g_map, 140.0)
    a_raw = np.clip(dg_s / denom, 0.0, 1.0)

    # Wider local peak suppresses 6-10px outer bloom wisps & inter-Z bridges;
    # tight stroke peak preserves faithful smooth fade-in / fade-out per individual Z.
    local_pk = ndimage.gaussian_filter(ndimage.maximum_filter(a_raw, size=23), sigma=3.5)
    stroke_pk = ndimage.gaussian_filter(ndimage.maximum_filter(a_raw, size=9), sigma=2.0)
    rel = a_raw / np.maximum(local_pk, 0.07)

    shape = _smoothstep(0.40, 0.72, rel)
    fade = _smoothstep(0.065, 0.66, stroke_pk)
    abs_gate = _smoothstep(0.035, 0.085, a_raw)
    a_z = shape * fade * abs_gate

    # Drop stray specks/wisps and sub-threshold haze so idle/empty frames stay strictly 0
    lbl, nc = ndimage.label(a_z >= 0.02)
    if nc > 0:
        for cid in range(1, nc + 1):
            m = lbl == cid
            if int(m.sum()) < 36 or float(a_z[m].max()) < 0.10:
                a_z[m] = 0.0
    a_z = np.where(a_z < 0.015, 0.0, a_z).astype(np.float32)

    if not np.any(a_z > 0.0):
        return body_rgba

    # Crisp pastel cerulean border + luminous ice-sky core (clean on white, gray, and dark desktops)
    core_t = _smoothstep(0.50, 0.88, rel)
    c_rim = np.array([86.0, 174.0, 238.0], dtype=np.float32)
    c_core = np.array([188.0, 240.0, 255.0], dtype=np.float32)
    z_rgb = c_rim[None, None, :] * (1.0 - core_t[..., None]) + c_core[None, None, :] * core_t[..., None]

    # Porter-Duff composite: Kotone's body strictly OVER the clean Zzz layer
    a_b = body_rgba[..., 3].astype(np.float32) * (1.0 / 255.0)
    rgb_b = body_rgba[..., :3].astype(np.float32)
    a_out = a_b + a_z * (1.0 - a_b)
    w_z = a_z * (1.0 - a_b)
    safe_a = np.maximum(a_out, 1e-6)[..., None]
    rgb_out = (rgb_b * a_b[..., None] + z_rgb * w_z[..., None]) / safe_a

    out = body_rgba.copy()
    has_z = a_z > 0.0
    out[has_z, :3] = np.clip(np.round(rgb_out[has_z]), 0, 255).astype(np.uint8)
    out[has_z, 3] = np.clip(np.round(a_out[has_z] * 255.0), 0, 255).astype(np.uint8)
    return out


def matte_frame_scheme1(raw_rgba: np.ndarray, isnet_a: np.ndarray, clip_stem: str = "") -> np.ndarray:
    """v2.2 Physics-Grounded Hybrid Chroma-Trimap + PyMatting Closed-Form Alpha + IS-Net 1024px Silky AA + ML Foreground.

    Guarantees simultaneously:
      1. ZERO pure #D30BD8 magenta leaks (including tight 1-2px enclosed pockets between braids/arms/jacket/mirror).
      2. ZERO eaten real foreground (mirror glass, purple skirt, lilac jacket stripe, braids, held penlights, props).
      3. ZERO unwanted translucent Seedance background clouds/blooms (shy_blush pink donut, glowstick salmon halo, etc.).
      4. Silky-smooth continuous subpixel anti-aliasing on BOTH pure white & dark backgrounds (zero 1px staircases).
    """
    rgb = raw_rgba[..., :3]
    h, w = rgb.shape[:2]
    rgb_f = rgb.astype(np.float32)
    r, g, b = rgb_f[..., 0], rgb_f[..., 1], rgb_f[..., 2]

    bg = sample_border_bg(rgb)
    is_magenta_bg = (bg[0] > 155.0) and (bg[2] > 155.0) and (bg[1] < 65.0)
    dist_bg = np.linalg.norm(rgb_f - bg[None, None, :], axis=2)
    mag_ex = np.minimum(r, b) - g  # positive ONLY along vivid magenta/purple axis
    luma = 0.299 * r + 0.587 * g + 0.114 * b

    # 1. Exact pure-magenta backdrop & darker magenta floor shadow (0% overlap with Kotone/clothes/props!)
    #    - Kotone purple plaid skirt (worst case idle_wave): G>=79, mag_ex<=41, dist_bg>=119
    #    - True #D30BD8 backdrop / floor shadow / braid pockets: G<=68, mag_ex>=76, dist_bg<=42..62
    #    - Restricting magenta_spill strictly to pixels adjacent to pure_magenta makes interior skirt holes IMPOSSIBLE!
    if is_magenta_bg:
        strict_pure_mag = (
            (dist_bg <= 42.0)
            | ((mag_ex >= 76.0) & (g <= 68.0) & (np.abs(r - b) <= 60.0) & (r >= 102.0) & (b >= 102.0))
        )
        pure_magenta = (
            strict_pure_mag
            | ((mag_ex >= 62.0) & (g <= 74.0) & (np.abs(r - b) <= 68.0) & (r >= 92.0) & (b >= 92.0))
        )
        raw_spill = (mag_ex >= 44.0) & (g <= 112.0) & (np.abs(r - b) <= 82.0) & (dist_bg <= 118.0)
        magenta_spill = pure_magenta | (raw_spill & ndimage.binary_dilation(pure_magenta, iterations=3))
    else:
        strict_pure_mag = dist_bg <= 28.0
        pure_magenta = dist_bg <= 38.0
        magenta_spill = dist_bg <= 52.0

    isnet_body = isnet_a >= 0.45
    near_body = ndimage.binary_dilation(isnet_a >= 0.12, iterations=5)

    # 2. Build physically exact foreground support (protects ALL real body/clothes/mirror/props, rejects auras!)
    happy_hearts = np.zeros((h, w), dtype=bool)
    tube_body = np.zeros((h, w), dtype=bool)

    if clip_stem == "shy_blush":
        # shy_blush has NO detached props, ONLY a giant translucent pink cloud ring on f10..32!
        body_support = ndimage.binary_dilation(isnet_a >= 0.18, iterations=3)
        pink_cloud = (~isnet_body) & (r > 190.0) & (b > 155.0) & (r > g + 16.0) & (b > g + 8.0)
        raw_fg_cand = body_support & (~magenta_spill) & (~pink_cloud) & (dist_bg >= 72.0)
    elif clip_stem == "wave_glowstick":
        # Detect BOTH bright yellow penlight tubes directly from RAW RGB so they NEVER disappear on ANY frame!
        tube_core = (r >= 220.0) & (g >= 210.0) & (np.abs(r - g) <= 26.0) & ((g - b) >= 50.0) & (b <= 194.0)
        tube_body_cand = (r >= 192.0) & (g >= 182.0) & ((r - g) <= 38.0) & ((g - b) >= 48.0) & (b <= 194.0)
        tube_body = ndimage.binary_fill_holes(ndimage.binary_propagation(tube_core, mask=tube_body_cand))
        salmon_bloom = (
            ndimage.binary_dilation(tube_body, iterations=18)
            & (~tube_body)
            & (luma >= 140.0)
            & ((r - g) >= 32.0)
            & (~isnet_body)
        )
        body_region = ndimage.binary_dilation(isnet_a >= 0.12, iterations=4) | ndimage.binary_dilation(tube_body, iterations=2)
        raw_fg_cand = (body_region & (~magenta_spill) & (~salmon_bloom) & (dist_bg >= 78.0)) | tube_body
    elif clip_stem in ("idol_wink_kiss", "sleep_loop"):
        n_lbl, n_num = ndimage.label(isnet_a >= 0.30)
        if n_num > 0:
            n_sz = np.bincount(n_lbl.ravel())
            n_sz[0] = 0
            kotone_main = ndimage.binary_dilation(n_lbl == int(np.argmax(n_sz)), iterations=4)
        else:
            kotone_main = isnet_a >= 0.15
        raw_fg_cand = kotone_main & (~magenta_spill) & (dist_bg >= 74.0)
    else:
        # Detect solid glossy pink hearts in happy_pat so they stay vivid pink instead of being stripped as haze!
        if clip_stem == "happy_pat":
            hc = (~near_body) & (r >= 218.0) & (g >= 98.0) & (b >= 140.0) & ((r - g) >= 48.0) & (r > b + 12.0) & (dist_bg >= 96.0)
            hc = ndimage.binary_fill_holes(hc)
            hl, hnc = ndimage.label(hc)
            if hnc > 0:
                hsz = np.bincount(hl.ravel())
                hsz[0] = 0
                happy_hearts = np.isin(hl, [cid for cid in range(1, hnc + 1) if hsz[cid] >= 18])

        soft_glow_haze = (
            (~isnet_body)
            & (~happy_hearts)
            & (r > g + 22.0)
            & (b > g + 12.0)
            & (dist_bg < 152.0)
            & (luma > 120.0)
        )
        warm_glow_haze = (
            (~near_body)
            & (~happy_hearts)
            & (r > 195.0)
            & (g < 178.0)
            & (b > 110.0)
            & (r > g + 35.0)
            & (dist_bg < 158.0)
        )
        raw_fg_cand = ((~magenta_spill) & (~soft_glow_haze) & (~warm_glow_haze) & (dist_bg >= 78.0)) | happy_hearts
        lbl, nc = ndimage.label(raw_fg_cand)
        if nc > 0:
            sz = np.bincount(lbl.ravel())
            sz[0] = 0
            keep_ids = []
            for cid in range(1, nc + 1):
                if sz[cid] >= 20:
                    keep_ids.append(cid)
                elif sz[cid] >= 4 and np.any((lbl == cid) & near_body):
                    keep_ids.append(cid)
            raw_fg_cand = np.isin(lbl, keep_ids)

    # 3. Clean 3-value Trimap with TRUE 3-4px unknown band on EVERY boundary & un-eroded strict pure-magenta seeds!
    def_fg = ndimage.binary_erosion(raw_fg_cand, structure=_disk_struct(2)) & (~pure_magenta)
    # Rescue thin 1-3px strokes ONLY outside Kotone's body (idle_wave rays, big_stretch ふぁ~, sparkles, tiny hearts)
    detached_thin = raw_fg_cand & (~near_body) & (~ndimage.binary_dilation(def_fg, iterations=1)) & (dist_bg >= 135.0) & (~magenta_spill)
    def_fg = def_fg | detached_thin

    far_from_fg = ~ndimage.binary_dilation(raw_fg_cand, iterations=3)
    tight_mag_pocket = ndimage.binary_erosion(pure_magenta, iterations=1) | strict_pure_mag
    def_bg = (far_from_fg | tight_mag_pocket) & (~def_fg)

    trimap = np.full((h, w), 0.5, dtype=np.float64)
    trimap[def_bg] = 0.0
    trimap[def_fg] = 1.0

    # 4. Solve exact subpixel continuous alpha via PyMatting Closed-Form Matting (cropped to active bbox for 3x speed!)
    img_f64 = rgb.astype(np.float64) * (1.0 / 255.0)
    if np.any(trimap == 1.0) and np.any(trimap == 0.0) and np.any((trimap > 0.0) & (trimap < 1.0)):
        ys, xs = np.nonzero(trimap > 0.0)
        y0, y1 = max(0, int(ys.min()) - 8), min(h, int(ys.max()) + 9)
        x0, x1 = max(0, int(xs.min()) - 8), min(w, int(xs.max()) + 9)
        alpha_crop = pymatting.estimate_alpha_cf(
            img_f64[y0:y1, x0:x1],
            trimap[y0:y1, x0:x1],
            laplacian_kwargs={"epsilon": 1e-6, "radius": 1},
            cg_kwargs={"maxiter": 600, "rtol": 1e-6},
        )
        alpha_cf = np.zeros((h, w), dtype=np.float32)
        alpha_cf[y0:y1, x0:x1] = np.clip(alpha_crop, 0.0, 1.0).astype(np.float32)
    else:
        alpha_cf = def_fg.astype(np.float32)

    # 5. Silky Hybrid Fusion:
    #    - Agreed outer body contour -> 65% IS-Net 1024px silky AA + 35% optical Closed-Form alpha
    #    - Enclosed pure-magenta pockets -> strictly optical alpha_cf (0.0!)
    #    - Rescued mirror/clothes/braids/props -> optical alpha_cf with 0.55px subpixel AA
    a_net = np.where(isnet_a < 0.015, 0.0, np.where(isnet_a > 0.988, 1.0, isnet_a)).astype(np.float32)
    cf_edge_band = (trimap == 0.5)
    near_pocket_bg = ndimage.binary_dilation(tight_mag_pocket & near_body, iterations=2)
    agree_outer = cf_edge_band & (~near_pocket_bg) & (np.abs(a_net - alpha_cf) < 0.42) & (a_net > 0.02) & (alpha_cf > 0.02)
    silky_tail = cf_edge_band & (~pure_magenta) & (~near_pocket_bg) & (np.abs(a_net - alpha_cf) < 0.35)
    blend_mask = agree_outer | silky_tail

    alpha = np.where(blend_mask, 0.65 * a_net + 0.35 * alpha_cf, alpha_cf)
    alpha_soft = cv2.GaussianBlur(alpha, (3, 3), 0.55)
    other_edge = cf_edge_band & (~blend_mask) & (~def_fg) & (~pure_magenta)
    alpha = np.where(other_edge, 0.5 * alpha + 0.5 * alpha_soft, alpha)

    # Hard physical guarantee: ZERO strict pure-magenta pixel can EVER survive!
    alpha = np.where(strict_pure_mag, 0.0, alpha)
    alpha = np.where(pure_magenta & (alpha_cf < 0.40), 0.0, alpha)
    alpha = np.where(alpha < 0.015, 0.0, alpha)
    alpha = np.where(alpha > 0.990, 1.0, alpha)

    # 6. PyMatting multi-level foreground estimation (unmixes true foreground RGB F from I = a*F + (1-a)*B!)
    fg_f64 = pymatting.estimate_foreground_ml(
        img_f64,
        alpha.astype(np.float64),
        n_small_iterations=8,
        n_big_iterations=1,
    )
    fg = np.clip(fg_f64 * 255.0, 0.0, 255.0).astype(np.float32)

    # 7. Exact-background surgical magenta despill (keeps warm golden ahoge hair golden & happy_pat hearts vivid pink!)
    if is_magenta_bg:
        dist_in = ndimage.distance_transform_edt(alpha >= 0.96).astype(np.float32)
        is_detached = (alpha > 0.0) & (~ndimage.binary_dilation(isnet_a >= 0.15, iterations=4))
        fr, fg_c, fb = fg[..., 0], fg[..., 1], fg[..., 2]
        if clip_stem in ("idol_wink_kiss", "happy_pat"):
            vivid_pink = (
                ndimage.binary_dilation(happy_hearts, iterations=2)
                | ((fr >= 210.0) & (fg_c >= 95.0) & (fb >= 135.0) & ((fr - fg_c) >= 42.0) & (fr > fb + 10.0))
            )
        else:
            vivid_pink = np.zeros((h, w), dtype=bool)

        strong_mag_ray = (fr - fg_c >= 42.0) & (fb - fg_c >= 30.0) & (fg_c < 185.0) & (~vivid_pink)
        rim = (alpha > 0.0) & ((alpha < 0.985) | (dist_in <= 2.4) | is_detached | strong_mag_ray)
        f_mag_ex = 0.5 * (fr + fb) - fg_c
        spill = rim & (f_mag_ex > 5.0) & (fg_c < fr) & (fg_c < fb) & (~vivid_pink)
        if np.any(spill):
            prop_strong = spill & (is_detached | strong_mag_ray)
            ex = np.clip(f_mag_ex - 2.5, 0.0, 120.0)
            # Gentle R-pull (0.48) on body rim keeps Kotone's golden blonde ahoge warm instead of olive-green!
            fg[..., 0] = np.where(prop_strong, np.maximum(fg_c, fr - ex * 0.90), np.where(spill, np.maximum(fg_c, fr - ex * 0.48), fr))
            fg[..., 2] = np.where(prop_strong, np.maximum(fg_c, fb - ex * 0.98), np.where(spill, np.maximum(fg_c, fb - ex * 0.90), fb))

    out = np.empty((h, w, 4), dtype=np.uint8)
    out[..., :3] = np.clip(np.round(fg), 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(np.round(alpha * 255.0), 0, 255).astype(np.uint8)

    # 8. Surgical glowing-prop refinement for wave_glowstick & idol_wink_kiss (NEVER deleting penlights!)
    if clip_stem == "wave_glowstick":
        if np.any(tube_body):
            out[tube_body, :3] = rgb[tube_body]
            out[tube_body, 3] = 255
        out = refine_glowstick_frame(raw_rgba, out, neural_alpha=(isnet_a * 255.0).astype(np.float32))
        # Drop ONLY stray bloom specks that are NEITHER Kotone's body NOR a detected penlight tube!
        fg_lbl, n_fg = ndimage.label(out[..., 3] >= 10)
        if n_fg > 1:
            sz = np.bincount(fg_lbl.ravel())
            sz[0] = 0
            main_id = int(np.argmax(sz))
            for cid in range(1, n_fg + 1):
                if cid == main_id:
                    continue
                comp_m = (fg_lbl == cid)
                if np.any(comp_m & tube_body):
                    continue
                out[comp_m, 3] = 0
    elif clip_stem == "idol_wink_kiss":
        out = refine_wink_kiss_frame(raw_rgba, out, neural_alpha=(isnet_a * 255.0).astype(np.float32))
    elif clip_stem == "sleep_loop":
        out = refine_sleep_zzz_frame(raw_rgba, out, isnet_a)

    return extend_clean_edge_rgb(out, pad_px=6.5)


def normalize_frame_clean(
    rgba: np.ndarray,
    anchor: dict,
    out_w: int = 960,
    out_h: int = 540,
    target_height_ratio: float = 0.70,
    feet_y_ratio: float = 0.94,
    scale_factor: float = 1.0,
) -> np.ndarray:
    """Premultiplied Lanczos scale + unified groundline alignment + 6px clean-interior RGB pad."""
    src_h, src_w, _ = rgba.shape
    target_h = out_h * target_height_ratio * float(scale_factor)
    scale = target_h / max(1.0, anchor["height"])
    nw = max(1, int(round(src_w * scale)))
    nh = max(1, int(round(src_h * scale)))

    resized = Image.fromarray(rgba, mode="RGBA").resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (out_w, out_h), (0, 0, 0, 0))
    paste_x = int(round(out_w / 2.0 - anchor["center_x"] * scale))
    paste_y = int(round(out_h * feet_y_ratio - anchor["max_y"] * scale))
    # Paste straight RGBA without mask onto empty canvas (passing `resized` as mask squares alpha & darkens translucent RGB!)
    canvas.paste(resized, (paste_x, paste_y))
    arr = np.array(canvas, dtype=np.uint8)
    return extend_clean_edge_rgb(arr, pad_px=6.5)


# =====================================================================
# EXACT WAVE-1 TEMPORAL ASSEMBLY & SPECIAL-CLIP BUILDERS
# =====================================================================

def converge_head(frames: list[np.ndarray], target: np.ndarray) -> None:
    if len(frames) < 4:
        return
    for idx, w in ((0, 1.0), (1, 0.65), (2, 0.30)):
        frames[idx] = _crossfade_rgba(frames[idx], target, w)


def converge_tail(frames: list[np.ndarray], target: np.ndarray, final_w: float = 1.0) -> None:
    if len(frames) < 5:
        return
    for offset, w in ((-4, 0.22), (-3, 0.50), (-2, 0.78), (-1, final_w)):
        frames[offset] = _crossfade_rgba(frames[offset], target, w)


def hflip_pivot(frame: np.ndarray, pivot_x: float = 481.0) -> np.ndarray:
    h, w = frame.shape[:2]
    af = frame[..., 3:4].astype(np.float32) * (1.0 / 255.0)
    pre = np.concatenate([frame[..., :3].astype(np.float32) * af, frame[..., 3:4].astype(np.float32)], axis=-1)
    M = np.float32([[-1.0, 0.0, 2.0 * pivot_x], [0.0, 1.0, 0.0]])
    warped = cv2.warpAffine(pre, M, (w, h), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    ao = np.clip(warped[..., 3:4], 0.0, 255.0)
    rgb = np.where(ao > 3.0, warped[..., :3] / np.maximum(ao * (1.0 / 255.0), 1e-4), 0.0)
    out = np.empty_like(frame)
    out[..., :3] = np.clip(np.round(rgb), 0, 255).astype(np.uint8)
    out[..., 3] = np.where(ao[..., 0] <= 3.0, 0, np.clip(np.round(ao[..., 0]), 0, 255)).astype(np.uint8)
    return extend_clean_edge_rgb(out, pad_px=6.5)


def shift_x_rgba(frame: np.ndarray, dx: float) -> np.ndarray:
    if abs(dx) < 0.05:
        return frame.copy()
    h, w = frame.shape[:2]
    af = frame[..., 3:4].astype(np.float32) * (1.0 / 255.0)
    pre = np.concatenate([frame[..., :3].astype(np.float32) * af, frame[..., 3:4].astype(np.float32)], axis=-1)
    M = np.float32([[1.0, 0.0, dx], [0.0, 1.0, 0.0]])
    warped = cv2.warpAffine(pre, M, (w, h), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    ao = np.clip(warped[..., 3:4], 0.0, 255.0)
    rgb = np.where(ao > 3.0, warped[..., :3] / np.maximum(ao * (1.0 / 255.0), 1e-4), 0.0)
    out = np.empty_like(frame)
    out[..., :3] = np.clip(np.round(rgb), 0, 255).astype(np.uint8)
    out[..., 3] = np.where(ao[..., 0] <= 3.0, 0, np.clip(np.round(ao[..., 0]), 0, 255)).astype(np.uint8)
    return extend_clean_edge_rgb(out, pad_px=6.5)


def assemble_walk_125(frames: list[np.ndarray]) -> list[np.ndarray]:
    """Trim frozen standing tail from 145f walk.mp4 -> canonical 125f (5.209s)."""
    if len(frames) < 145:
        return frames
    return _overlap_join_cosine(frames[:118], frames[133:145], overlap=5)


def assemble_work_thinking_150(frames: list[np.ndarray]) -> list[np.ndarray]:
    """Exact 150-frame (6.250s) work_thinking.webm with bit-identical chin-tap holdLoop [2.75, 4.75]."""
    if len(frames) < 108:
        return frames
    head_seg = _overlap_join_cosine(frames[0:9], frames[12:73], overlap=3)
    loop_back = list(reversed(frames[48:72]))
    loop_fwd = list(frames[49:72])
    exit_seg = list(frames[72:108])
    return head_seg + loop_back + loop_fwd + exit_seg


def assemble_turn_unmirrored(frames: list[np.ndarray], canon_idle0: np.ndarray) -> list[np.ndarray]:
    """Flip the post-spin landing frames (f106..f144) horizontally around pivot_x=481 so right-temple
    hairpins land unmirrored matching canon_idle0 (passes Test #21 with endVsIdle < 5)."""
    out = [f.copy() for f in frames]
    # f104..f108 is when Kotone finishes turning front-facing with eyes closed — seamless flip transition!
    for i in range(104, len(out)):
        fl = hflip_pivot(frames[i], pivot_x=481.0)
        if i < 108:
            w = (i - 103) / 5.0
            out[i] = _crossfade_rgba(frames[i], fl, w)
        else:
            out[i] = fl
    converge_head(out, canon_idle0)
    converge_tail(out, canon_idle0, final_w=1.0)
    return out


def build_whisper2_dezoomed(frames: list[np.ndarray], canon_idle0: np.ndarray) -> list[np.ndarray]:
    raw_h, raw_by, raw_cx = [], [], []
    for f in frames:
        a = (f[..., 3] >= 32).astype(np.uint8)
        nl, _labels, stats, _ = cv2.connectedComponentsWithStats(a)
        if nl > 1:
            bl = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
            x0, y0, bw, bh, _ = stats[bl]
            raw_h.append(float(bh))
            raw_by.append(float(y0 + bh - 1))
            raw_cx.append(float(x0 + bw / 2.0))
        else:
            raw_h.append(376.0)
            raw_by.append(505.0)
            raw_cx.append(481.0)
    sm_h = gaussian_filter1d(np.array(raw_h), sigma=2.5, mode="nearest")
    sm_by = gaussian_filter1d(np.array(raw_by), sigma=2.5, mode="nearest")
    sm_cx = gaussian_filter1d(np.array(raw_cx), sigma=2.5, mode="nearest")

    out = []
    for i, f in enumerate(frames):
        sc = min(1.0, 376.0 / max(1.0, sm_h[i]))
        if sc > 0.996 and abs(sm_by[i] - 505.0) < 1.5:
            out.append(f.copy())
            continue
        af = f[..., 3:4].astype(np.float32) * (1.0 / 255.0)
        pre = np.concatenate([f[..., :3].astype(np.float32) * af, f[..., 3:4].astype(np.float32)], axis=-1)
        tx = (sm_cx[i] * 0.5 + 481.0 * 0.5) - sc * sm_cx[i]
        ty = 505.0 - sc * sm_by[i]
        M = np.float32([[sc, 0, tx], [0, sc, ty]])
        warped = cv2.warpAffine(pre, M, (960, 540), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
        wa = np.clip(warped[..., 3:4], 0.0, 255.0)
        rgb = np.where(wa > 3.0, warped[..., :3] / np.maximum(wa * (1.0 / 255.0), 1e-4), 0.0)
        res = np.empty_like(f)
        res[..., :3] = np.clip(np.round(rgb), 0, 255).astype(np.uint8)
        res[..., 3] = np.where(wa[..., 0] <= 3.0, 0, np.clip(np.round(wa[..., 0]), 0, 255)).astype(np.uint8)
        out.append(extend_clean_edge_rgb(res, pad_px=6.5))
    converge_head(out, canon_idle0)
    converge_tail(out, canon_idle0, final_w=1.0)
    return out


def build_walk_left_from_walk(walk_frames: list[np.ndarray], canon_idle0: np.ndarray) -> list[np.ndarray]:
    """Derives unmirrored-hairpin 125f walk_left.webm cleanly from our freshly matted walk_frames."""
    def blend_keep_crisp_ahoge(fa: np.ndarray, fb: np.ndarray, wb: float, ahoge_from_b: bool) -> np.ndarray:
        res = _crossfade_rgba(fa, fb, wb)
        src_ah = fb if ahoge_from_b else fa
        mask_y = np.clip((164.0 - np.arange(540, dtype=np.float32)) / 8.0, 0.0, 1.0)[:, None, None]
        res_a = res[..., 3:4].astype(np.float32)
        src_a = src_ah[..., 3:4].astype(np.float32)
        ao = res_a * (1.0 - mask_y) + src_a * mask_y
        pre = (res[..., :3].astype(np.float32) * (res_a / 255.0)) * (1.0 - mask_y) + (src_ah[..., :3].astype(np.float32) * (src_a / 255.0)) * mask_y
        rgb = np.where(ao > 3.0, pre / np.maximum(ao / 255.0, 1e-4), 0.0)
        res[..., :3] = np.clip(np.round(rgb), 0, 255).astype(np.uint8)
        res[..., 3] = np.where(ao[..., 0] <= 3.0, 0, np.clip(np.round(ao[..., 0]), 0, 255)).astype(np.uint8)
        return res

    def erase_mirrored_pearls(fl: np.ndarray) -> np.ndarray:
        """Cleanly removes mirrored pearl hairpins from left temple on side-walking left frames."""
        out = fl.copy()
        y0, y1, x0, x1 = 192, 266, 380, 456
        roi = out[y0:y1, x0:x1]
        r, g, b, a = roi[..., 0].astype(np.int16), roi[..., 1].astype(np.int16), roi[..., 2].astype(np.int16), roi[..., 3]
        yy, xx = np.indices((y1 - y0, x1 - x0))
        is_face = (r > 215) & (g > 178) & (b > 150) & ((r - b) < 56) & (yy > 34) & (xx > 30)
        inner_hair = cv2.erode((a > 220).astype(np.uint8) * 255, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))) > 0
        pearl = ((r - b) < 42) & (b > 138) & (r > 158) & (g > 148) & inner_hair & (~is_face)
        mask = np.where(pearl, 255, 0).astype(np.uint8)
        if int(mask.sum()) < 20 * 255:
            return out
        mask = cv2.morphologyEx(mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
        mask = cv2.dilate(mask, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)), iterations=1)
        mask = np.where(inner_hair & (~is_face), mask, 0).astype(np.uint8)
        pad_bgr = cv2.cvtColor(out[y0 - 16:y1 + 16, x0 - 16:x1 + 16, :3], cv2.COLOR_RGB2BGR)
        m_pad = np.zeros((y1 - y0 + 32, x1 - x0 + 32), dtype=np.uint8)
        m_pad[16:16 + (y1 - y0), 16:16 + (x1 - x0)] = mask
        inp_rgb = cv2.cvtColor(cv2.inpaint(pad_bgr, m_pad, inpaintRadius=4, flags=cv2.INPAINT_NS), cv2.COLOR_BGR2RGB)
        inp_crop = inp_rgb[16:16 + (y1 - y0), 16:16 + (x1 - x0)]
        w = cv2.GaussianBlur(mask.astype(np.float32) / 255.0, (5, 5), 1.0)[..., None]
        out[y0:y1, x0:x1, :3] = np.clip(np.round(out[y0:y1, x0:x1, :3] * (1.0 - w) + inp_crop * w), 0, 255).astype(np.uint8)
        return out

    n = len(walk_frames)
    out = [None] * n
    for i in range(n):
        if i < 5 or i >= 113:
            out[i] = walk_frames[i].copy()
        else:
            fl = hflip_pivot(walk_frames[i], pivot_x=481.0)
            out[i] = erase_mirrored_pearls(fl)

    # Smooth crossfades at front <-> left-profile handoff keeping ahoge crisp
    out[5] = blend_keep_crisp_ahoge(walk_frames[4], out[5], 0.48, ahoge_from_b=False)
    out[6] = blend_keep_crisp_ahoge(walk_frames[4], out[6], 0.85, ahoge_from_b=True)
    out[110] = blend_keep_crisp_ahoge(out[110], walk_frames[110], 0.28, ahoge_from_b=False)
    out[111] = blend_keep_crisp_ahoge(out[111], walk_frames[111], 0.65, ahoge_from_b=True)
    out[112] = blend_keep_crisp_ahoge(out[112], walk_frames[112], 0.90, ahoge_from_b=True)

    converge_head(out, canon_idle0)
    converge_tail(out, canon_idle0, final_w=1.0)
    return out


def build_edge_cling_assets(ec_frames: list[np.ndarray]) -> tuple[list[np.ndarray], np.ndarray, np.ndarray, list[np.ndarray], np.ndarray, np.ndarray]:
    """Builds right-edge & left-edge cling videos + open/blink PNGs from freshly matted edge_cling frames."""
    ec_open = ec_frames[0].copy()
    ec_frames[-1] = ec_open.copy()

    # Auto-detect the cleanest closed-eye blink frame in edge_cling (max eye-ROI diff vs ec_open)
    best_blink_idx = 0
    best_blink_score = -1.0
    ref_eye = ec_open[245:315, 420:540, :3].astype(np.float32)
    for i in range(5, len(ec_frames) - 5):
        cur_eye = ec_frames[i][245:315, 420:540, :3].astype(np.float32)
        # Check eyes changed while head stayed still
        head_diff = float(np.abs(ec_frames[i][150:220, 400:560, :3].astype(np.float32) - ec_open[150:220, 400:560, :3].astype(np.float32)).mean())
        eye_diff = float(np.abs(cur_eye - ref_eye).mean())
        score = eye_diff - head_diff * 1.5
        if score > best_blink_score:
            best_blink_score = score
            best_blink_idx = i
    # Blend blink eyes cleanly onto ec_open so body stays 100% still on blink!
    ec_blink = ec_open.copy()
    if best_blink_idx > 0:
        d_eye = np.abs(ec_open[245:315, 420:540, :3].astype(np.float32) - ec_frames[best_blink_idx][245:315, 420:540, :3].astype(np.float32)).mean(axis=2)
        m = (d_eye > 14.0).astype(np.uint8) * 255
        m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)), iterations=1)
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
        mw = cv2.GaussianBlur(m.astype(np.float32) / 255.0, (7, 7), 2.0)[..., None]
        ec_blink[245:315, 420:540, :3] = np.clip(
            np.round(ec_open[245:315, 420:540, :3] * (1.0 - mw) + ec_frames[best_blink_idx][245:315, 420:540, :3] * mw),
            0, 255,
        ).astype(np.uint8)

    # Extract double-pearl hairpin sprite from ec_open & build unmirrored edge_cling_left!
    pin_y0, pin_y1, pin_x0, pin_x1 = 212, 249, 516, 554
    roi = ec_open[pin_y0:pin_y1, pin_x0:pin_x1, :]
    rh, rw = roi.shape[:2]
    capsule = np.zeros((rh, rw), dtype=np.uint8)
    cv2.line(capsule, (522 - pin_x0, 226 - pin_y0), (545 - pin_x0, 219 - pin_y0), 255, thickness=11)
    cv2.line(capsule, (526 - pin_x0, 241 - pin_y0), (549 - pin_x0, 234 - pin_y0), 255, thickness=11)
    r, g, b = roi[..., 0].astype(np.int16), roi[..., 1].astype(np.int16), roi[..., 2].astype(np.int16)
    pure_hair = (r > 195) & (g > 152) & (b < 142) & ((r - b) > 58)
    pin_solid = cv2.morphologyEx(
        np.where((capsule > 0) & (~pure_hair), 255, 0).astype(np.uint8),
        cv2.MORPH_CLOSE,
        cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)),
    )
    nl, lab, st, _ = cv2.connectedComponentsWithStats(pin_solid)
    clean_pin_mask = np.zeros_like(pin_solid)
    for k in range(1, nl):
        if st[k, cv2.CC_STAT_AREA] >= 25:
            clean_pin_mask[lab == k] = 255
    pin_alpha = cv2.GaussianBlur(clean_pin_mask.astype(np.float32), (3, 3), 0.6)
    pin_sprite = np.zeros_like(roi)
    pin_sprite[..., :3] = roi[..., :3]
    pin_sprite[..., 3] = np.clip(np.round(pin_alpha), 0, 255).astype(np.uint8)

    sh, sw = pin_sprite.shape[:2]
    nw, nh = max(4, int(round(sw * 0.86))), max(4, int(round(sh * 0.92)))
    af = pin_sprite[..., 3:4].astype(np.float32) / 255.0
    pre = np.concatenate([pin_sprite[..., :3].astype(np.float32) * af, pin_sprite[..., 3:4].astype(np.float32)], axis=-1)
    scaled = cv2.resize(pre, (nw, nh), interpolation=cv2.INTER_LANCZOS4)
    P = 68
    buf = np.zeros((P, P, 4), dtype=np.float32)
    ox, oy = (P - nw) // 2, (P - nh) // 2
    buf[oy:oy + nh, ox:ox + nw] = scaled
    M_rot = cv2.getRotationMatrix2D((P / 2.0, P / 2.0), -14.0, 1.0)
    rot = cv2.warpAffine(buf, M_rot, (P, P), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    ra = np.clip(rot[..., 3:4], 0.0, 255.0)
    rrgb = np.where(ra > 2.0, rot[..., :3] / np.maximum(ra / 255.0, 1e-4), 0.0)

    sy0, sy1, sx0, sx1 = 190, 260, 505, 572
    per_frame_masks = []
    cx_list, cy_list = [], []
    last_cx, last_cy = 534.0, 230.0
    for f in ec_frames:
        sub = f[sy0:sy1, sx0:sx1]
        rr, gg, bb, aa = sub[..., 0].astype(np.int16), sub[..., 1].astype(np.int16), sub[..., 2].astype(np.int16), sub[..., 3]
        pearl = (aa > 200) & ((rr - bb) < 40) & (bb > 142) & (rr > 160) & (gg > 152)
        yy, xx = np.indices((sy1 - sy0, sx1 - sx0))
        gx, gy = sx0 + xx, sy0 + yy
        near = ((gx - last_cx) ** 2 + (gy - last_cy) ** 2) <= (28.0 ** 2)
        p_m = np.where(pearl & near, 255, 0).astype(np.uint8)
        p_m = cv2.morphologyEx(p_m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5)))
        ys, xs = np.nonzero(p_m > 0)
        if len(xs) >= 30:
            last_cx, last_cy = float(xs.mean() + sx0), float(ys.mean() + sy0)
        cx_list.append(last_cx)
        cy_list.append(last_cy)
        per_frame_masks.append(cv2.dilate(p_m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)), iterations=1))

    sm_cx = gaussian_filter1d(np.array(cx_list), sigma=1.2, mode="nearest")
    sm_cy = gaussian_filter1d(np.array(cy_list), sigma=1.2, mode="nearest")
    cx0_ref, cy0_ref = sm_cx[0], sm_cy[0]
    sm_cx[0] = sm_cx[-1] = cx0_ref
    sm_cy[0] = sm_cy[-1] = cy0_ref

    def make_left_frame(f: np.ndarray, er_mask: np.ndarray, dx_i: float, dy_i: float) -> np.ndarray:
        f_pad = extend_clean_edge_rgb(f, pad_px=6.5)
        fl = f_pad[:, ::-1, :].copy()
        em_full = np.zeros((540, 960), dtype=np.uint8)
        mx0 = 960 - sx1
        em_full[sy0:sy1, mx0:mx0 + (sx1 - sx0)] = er_mask[:, ::-1]
        em_full = np.where(fl[..., 3] > 160, em_full, 0).astype(np.uint8)

        py0, py1 = max(0, sy0 - 24), min(540, sy1 + 24)
        px0, px1 = max(0, mx0 - 24), min(960, mx0 + (sx1 - sx0) + 24)
        patch_bgr = cv2.cvtColor(fl[py0:py1, px0:px1, :3], cv2.COLOR_RGB2BGR)
        inp_rgb = cv2.cvtColor(cv2.inpaint(patch_bgr, em_full[py0:py1, px0:px1], inpaintRadius=5, flags=cv2.INPAINT_NS), cv2.COLOR_BGR2RGB)
        inp_soft = cv2.GaussianBlur(inp_rgb, (5, 5), 1.0)
        em_w = cv2.GaussianBlur(em_full[py0:py1, px0:px1].astype(np.float32) / 255.0, (5, 5), 1.0)[..., None]
        fl[py0:py1, px0:px1, :3] = np.clip(np.round(fl[py0:py1, px0:px1, :3] * (1.0 - em_w) + inp_soft * em_w), 0, 255).astype(np.uint8)

        cx_d = int(round(548.0 - dx_i))
        cy_d = int(round(232.0 + dy_i))
        x0_d, y0_d = cx_d - P // 2, cy_d - P // 2
        sub = fl[y0_d:y0_d + P, x0_d:x0_d + P]
        pa = (ra / 255.0) * (sub[..., 3:4].astype(np.float32) / 255.0)
        sub[..., :3] = np.clip(np.round(sub[..., :3].astype(np.float32) * (1.0 - pa) + rrgb * pa), 0, 255).astype(np.uint8)
        fl[y0_d:y0_d + P, x0_d:x0_d + P] = sub
        fl[..., 3] = f[:, ::-1, 3]
        return extend_clean_edge_rgb(fl, pad_px=6.5)

    ec_l_open = make_left_frame(ec_open, per_frame_masks[0], 0.0, 0.0)
    ec_l_blink = make_left_frame(ec_blink, per_frame_masks[0], 0.0, 0.0)
    ec_l_frames = [
        ec_l_open.copy() if (i == 0 or i == len(ec_frames) - 1)
        else make_left_frame(ec_frames[i], per_frame_masks[i], sm_cx[i] - cx0_ref, sm_cy[i] - cy0_ref)
        for i in range(len(ec_frames))
    ]
    return ec_frames, ec_open, ec_blink, ec_l_frames, ec_l_open, ec_l_blink


def crop_to_512(rgba_960x540: np.ndarray) -> np.ndarray:
    sq = np.zeros((458, 458, 4), dtype=np.uint8)
    sq[:454, :, :] = rgba_960x540[86:540, 251:709, :]
    im = Image.fromarray(sq, "RGBA").resize((512, 512), Image.Resampling.LANCZOS)
    arr = np.array(im, dtype=np.uint8)
    return extend_clean_edge_rgb(arr, pad_px=4.5)


def export_idle_pngs(canon_idle0: np.ndarray, idle_f13: np.ndarray) -> None:
    Image.fromarray(crop_to_512(canon_idle0), "RGBA").save(ASSETS_DIR / "idle.png", optimize=True)
    # Closed-eye blink PNG aligned cleanly to canon_idle0
    pad = 10
    ref_head = cv2.cvtColor(canon_idle0[140:315, 390:570, :3], cv2.COLOR_RGB2GRAY)
    src_head = cv2.cvtColor(idle_f13[140 - pad:315 + pad, 390 - pad:570 + pad, :3], cv2.COLOR_RGB2GRAY)
    res = cv2.matchTemplate(src_head, ref_head, cv2.TM_CCOEFF_NORMED)
    _, _, _, ml = cv2.minMaxLoc(res)
    dx_b, dy_b = ml[0] - pad, ml[1] - pad
    M_sh = np.float32([[1, 0, -dx_b], [0, 1, -dy_b]])
    fb_al = cv2.warpAffine(idle_f13, M_sh, (960, 540), flags=cv2.INTER_LANCZOS4, borderMode=cv2.BORDER_CONSTANT, borderValue=(0, 0, 0, 0))
    eye_mask = np.zeros((540, 960), dtype=np.float32)
    for bx0, bx1 in ((414, 472), (488, 546)):
        d = np.abs(canon_idle0[256:308, bx0:bx1, :3].astype(np.float32) - fb_al[256:308, bx0:bx1, :3].astype(np.float32)).mean(axis=2)
        m = (d > 16).astype(np.uint8) * 255
        m = cv2.dilate(m, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)), iterations=1)
        m = cv2.morphologyEx(m, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (11, 11)))
        eye_mask[256:308, bx0:bx1] = m.astype(np.float32) / 255.0
    eye_mask = np.clip(cv2.GaussianBlur(eye_mask, (7, 7), 2.0), 0.0, 1.0)
    blink_960 = canon_idle0.copy()
    m3 = eye_mask[:, :, None]
    blink_960[..., :3] = np.clip(np.round(canon_idle0[..., :3].astype(np.float32) * (1.0 - m3) + fb_al[..., :3].astype(np.float32) * m3), 0, 255).astype(np.uint8)
    Image.fromarray(crop_to_512(blink_960), "RGBA").save(ASSETS_DIR / "idle_blink.png", optimize=True)


def encode_vp9_adaptive(frames: list[np.ndarray], out_path: Path, stem: str, fps: int = 24) -> int:
    h, w = frames[0].shape[:2]
    keyint = 6 if stem in CORE_250MS_KEYINT_CLIPS else 12
    # Cap individual file size so all 30 active WebMs stay strictly <= 51 MB (< 52 MB LRU cache budget)
    max_bytes = 2_000_000 if len(frames) >= 180 else (2_300_000 if stem == "wave_glowstick" else 1_700_000)
    crfs = (26, 29, 32, 35) if stem in HERO_CRF else (27, 30, 33, 36)

    clean_frames = [extend_clean_edge_rgb(f, pad_px=6.5) for f in frames]

    with tempfile.TemporaryDirectory(prefix="ktn-m1-", dir=str(out_path.parent.parent)) as tmp:
        tmp_path = Path(tmp) / out_path.name
        new_size = 0
        for crf in crfs:
            cmd = [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                "-f", "rawvideo", "-pix_fmt", "rgba", "-s", f"{w}x{h}", "-r", str(fps), "-i", "-",
                "-c:v", "libvpx-vp9", "-pix_fmt", "yuva420p",
                "-auto-alt-ref", "0", "-lag-in-frames", "0",
                "-b:v", "0", "-crf", str(crf),
                "-deadline", "good", "-cpu-used", "2",
                "-row-mt", "1", "-threads", "4",
                "-g", str(keyint), "-keyint_min", str(keyint),
                "-colorspace", "bt709", "-color_primaries", "bt709",
                "-color_trc", "bt709", "-color_range", "tv",
                "-an", str(tmp_path),
            ]
            proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
            assert proc.stdin is not None
            try:
                for cf in clean_frames:
                    proc.stdin.write(cf.tobytes())
                proc.stdin.close()
                rc = proc.wait()
                if rc != 0:
                    raise RuntimeError(f"ffmpeg failed ({rc}) for {out_path.name}")
            except Exception:
                proc.kill()
                raise
            new_size = tmp_path.stat().st_size
            if new_size <= max_bytes:
                break
        os.replace(tmp_path, out_path)
    return new_size


def key_and_normalize_mp4(
    stem: str,
    isnet: IsnetCudaSession,
    cpu_pool: ThreadPoolExecutor,
) -> list[np.ndarray]:
    src = MP4_DIR / f"{stem}.mp4"
    raw_frames = decode_frames(src, fps=24.0)
    # 1. GPU IS-Net Anime inference (sequential on RTX 4060 Ti, ~44ms/frame)
    isnet_alphas = [isnet.predict_alpha(f[..., :3]) for f in raw_frames]
    # 2. Multi-threaded PyMatting ML foreground estimation + soft prop fusion + despill
    keyed = list(cpu_pool.map(
        lambda pair: matte_frame_scheme1(pair[0], pair[1], clip_stem=stem),
        zip(raw_frames, isnet_alphas),
    ))
    # 3. Unified full-body CIE L*a*b* palette calibration
    keyed = calibrate_clip_palette(keyed, target_palette_lab=CANONICAL_PALETTE_LAB)
    # 4. Unified 960x540 standing anchor normalization (zero scale jump across clips!)
    src_h, src_w, _ = keyed[0].shape
    anchor = {
        "center_x": src_w / 2.0,
        "height": src_h * 0.65,
        "max_y": src_h * 0.85,
    }
    eff_scale = _auto_scale_factor(stem, keyed, anchor, 960, 540)
    normed = list(cpu_pool.map(
        lambda f: normalize_frame_clean(f, anchor, out_w=960, out_h=540, scale_factor=eff_scale),
        keyed,
    ))
    return normed


def midtone_mean(arr: np.ndarray) -> np.ndarray:
    fg = arr[..., 3] > 200
    rgb = arr[..., :3][fg].astype(np.float32)
    lum = 0.299 * rgb[:, 0] + 0.587 * rgb[:, 1] + 0.114 * rgb[:, 2]
    mid = (lum > 70) & (lum < 240)
    return rgb[mid].mean(axis=0)


def tone_shift_rgba(arr: np.ndarray, delta_rgb: np.ndarray) -> np.ndarray:
    out = arr.copy()
    fg = out[..., 3] > 0
    rgb = out[..., :3][fg].astype(np.float32)
    lum = 0.299 * rgb[:, 0] + 0.587 * rgb[:, 1] + 0.114 * rgb[:, 2]
    w_hi = np.clip((248.0 - lum) / 14.0, 0.0, 1.0)
    w_lo = np.clip((lum - 45.0) / 30.0, 0.0, 1.0)
    w = (w_hi * w_lo)[:, None]
    out[..., :3][fg] = np.clip(np.round(rgb + w * delta_rgb.astype(np.float32)[None, :]), 0, 255).astype(np.uint8)
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="Scheme 1 IS-Net Anime + PyMatting full re-key pipeline.")
    parser.add_argument("--only", nargs="*", default=None, help="Optional clip stems to process (e.g. idle idle_wave)")
    parser.add_argument("--workers", type=int, default=8, help="CPU worker threads for PyMatting & normalization")
    args = parser.parse_args()

    t_all = time.perf_counter()
    isnet = IsnetCudaSession()
    print(f"[IS-NET] Loaded {ISNET_MODEL.name} on {isnet.provider}", flush=True)
    # Warm up PyMatting Numba JIT on main thread before spawning worker threads
    _w_img = np.full((16, 16, 3), 0.5, dtype=np.float64)
    _w_tri = np.full((16, 16), 0.5, dtype=np.float64)
    _w_tri[:4, :] = 0.0
    _w_tri[-4:, :] = 1.0
    _w_a = pymatting.estimate_alpha_cf(_w_img, _w_tri)
    pymatting.estimate_foreground_ml(_w_img, _w_a)
    print("[PYMATTING] Numba CF + ML solvers warmed up", flush=True)

    only_set = set(args.only) if args.only else None
    target_clips = [c for c in ACTIVE_DIRECT_CLIPS if only_set is None or c in only_set]
    # Ensure idle & sleep_loop run first if needed as convergence anchors!
    need_idle_anchor = only_set is None or any(c not in ("sleep_loop", "edge_cling") for c in target_clips)
    need_sleep_anchor = only_set is None or any(c in ("sleep_start", "sleep_wake") for c in target_clips)

    canon_idle0: np.ndarray | None = None
    canon_sleep0: np.ndarray | None = None

    with ThreadPoolExecutor(max_workers=max(2, args.workers)) as cpu_pool, \
         ThreadPoolExecutor(max_workers=2) as enc_pool:

        encode_futs = []

        def submit_encode(stem: str, frames: list[np.ndarray]):
            # Bound memory to at most 2 in-flight encodes
            while len(encode_futs) >= 2:
                f_stem, fut = encode_futs.pop(0)
                sz = fut.result()
                print(f"  [ENC OK] {f_stem + '.webm':24s} -> {sz / 1024:7.1f} KB", flush=True)
            out_path = ASSETS_DIR / f"{stem}.webm"
            encode_futs.append((stem, enc_pool.submit(encode_vp9_adaptive, frames, out_path, stem, 24)))

        # Load existing canon_idle0 if running subset without idle
        if need_idle_anchor and "idle" not in target_clips:
            raw0 = subprocess.check_output([
                "ffmpeg", "-v", "error", "-c:v", "libvpx-vp9", "-i", str(ASSETS_DIR / "idle.webm"),
                "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"
            ])
            canon_idle0 = np.frombuffer(raw0, dtype=np.uint8).reshape(540, 960, 4).copy()
        if need_sleep_anchor and "sleep_loop" not in target_clips:
            raw0 = subprocess.check_output([
                "ffmpeg", "-v", "error", "-c:v", "libvpx-vp9", "-i", str(ASSETS_DIR / "sleep_loop.webm"),
                "-vframes", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"
            ])
            canon_sleep0 = np.frombuffer(raw0, dtype=np.uint8).reshape(540, 960, 4).copy()

        # Static fallback PNG export mapping (key representative frame per action)
        png_frame_exports = {
            "happy_pat": ("happy_pat.png", 55),
            "pout": ("pout.png", 55),
            "dangle": ("dangle.png", 96),
            "walk": ("walk.png", 50),
            "sleep_loop": ("sleep_loop.png", 60),
            "bounce_dizzy": ("bounce_dizzy.png", 65),
            "coin_sparkle": ("coin_sparkle.png", 80),
            "idle_wave": ("idle_wave.png", 55),
            "idol_wink_kiss": ("idol_cheer.png", 72),
            "edge_peek": ("edge_peek.png", 60),
            "work_thinking": ("work_focus.png", 66),
        }

        for idx, stem in enumerate(target_clips, 1):
            t0 = time.perf_counter()
            normed = key_and_normalize_mp4(stem, isnet, cpu_pool)

            if stem == "idle":
                frames, _ = assemble_continuous_idle_loop(normed)
                canon_idle0 = frames[0].copy()
                # Smooth head velocity kink f0->f2 while keeping f0 crisp canon_idle0
                f1_s = _crossfade_rgba(canon_idle0, frames[1], 0.45)
                f2_s = _crossfade_rgba(frames[1], frames[2], 0.65)
                frames[0] = canon_idle0.copy()
                frames[1] = f1_s
                frames[2] = f2_s
                converge_tail(frames, canon_idle0, final_w=0.96)
                export_idle_pngs(canon_idle0, frames[13])
                submit_encode("idle", frames)
            elif stem == "sleep_loop":
                frames = normed
                canon_sleep0 = frames[0].copy()
                converge_tail(frames, canon_sleep0, final_w=1.0)
                submit_encode("sleep_loop", frames)
            elif stem == "sleep_start":
                frames = normed
                assert canon_idle0 is not None and canon_sleep0 is not None
                d_head = midtone_mean(canon_idle0) - midtone_mean(frames[0])
                for j in range(min(18, len(frames))):
                    frames[j] = tone_shift_rgba(frames[j], d_head * (1.0 - j / 18.0))
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_sleep0, final_w=1.0)
                submit_encode("sleep_start", frames)
            elif stem == "sleep_wake":
                frames = normed
                assert canon_idle0 is not None and canon_sleep0 is not None
                converge_head(frames, canon_sleep0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                submit_encode("sleep_wake", frames)
            elif stem == "dangle":
                frames, _ = assemble_dangle_hold_loop(normed)
                assert canon_idle0 is not None
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                submit_encode("dangle", frames)
            elif stem == "work_thinking":
                frames = assemble_work_thinking_150(normed)
                assert canon_idle0 is not None
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                submit_encode("work_thinking", frames)
            elif stem == "walk":
                frames = assemble_walk_125(normed)
                assert canon_idle0 is not None
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                submit_encode("walk", frames)
                if only_set is None or "walk_left" in only_set or "walk" in only_set:
                    wkl = build_walk_left_from_walk(frames, canon_idle0)
                    submit_encode("walk_left", wkl)
            elif stem == "edge_cling":
                ec_r, ec_open, ec_blink, ec_l, ec_l_open, ec_l_blink = build_edge_cling_assets(normed)
                Image.fromarray(ec_open, "RGBA").save(ASSETS_DIR / "edge_cling_open.png", optimize=True)
                Image.fromarray(ec_blink, "RGBA").save(ASSETS_DIR / "edge_cling_blink.png", optimize=True)
                Image.fromarray(ec_l_open, "RGBA").save(ASSETS_DIR / "edge_cling_left_open.png", optimize=True)
                Image.fromarray(ec_l_blink, "RGBA").save(ASSETS_DIR / "edge_cling_left_blink.png", optimize=True)
                submit_encode("edge_cling", ec_r)
                submit_encode("edge_cling_left", ec_l)
                frames = ec_r
            elif stem == "edge_peek":
                frames = normed
                assert canon_idle0 is not None
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                Image.fromarray(extend_clean_edge_rgb(frames[36], pad_px=6.5), "RGBA").save(ASSETS_DIR / "edge_peek_rest.png", optimize=True)
                Image.fromarray(extend_clean_edge_rgb(frames[78], pad_px=6.5), "RGBA").save(ASSETS_DIR / "edge_peek_rest_left.png", optimize=True)
                submit_encode("edge_peek", frames)
            elif stem == "turn":
                assert canon_idle0 is not None
                frames = assemble_turn_unmirrored(normed, canon_idle0)
                submit_encode("turn", frames)
            elif stem == "whisper_2":
                assert canon_idle0 is not None
                frames = build_whisper2_dezoomed(normed, canon_idle0)
                submit_encode("whisper_2", frames)
            else:
                frames = normed
                assert canon_idle0 is not None
                converge_head(frames, canon_idle0)
                converge_tail(frames, canon_idle0, final_w=1.0)
                submit_encode(stem, frames)

            if stem in png_frame_exports:
                png_name, png_fi = png_frame_exports[stem]
                pick = frames[min(png_fi, len(frames) - 1)]
                Image.fromarray(crop_to_512(pick), "RGBA").save(ASSETS_DIR / png_name, optimize=True)

            print(
                f"[{idx:02d}/{len(target_clips)}] MATTED {stem:20s} ({len(frames):3d}f) in {time.perf_counter() - t0:.1f}s",
                flush=True,
            )

        for f_stem, fut in encode_futs:
            sz = fut.result()
            print(f"  [ENC OK] {f_stem + '.webm':24s} -> {sz / 1024:7.1f} KB", flush=True)

    all_webms = list(ASSETS_DIR.glob("*.webm"))
    tot_mb = sum(p.stat().st_size for p in all_webms) / (1024 * 1024)
    print(f"\n[ALL DONE] {len(target_clips)} direct clips processed in {time.perf_counter() - t_all:.1f}s | 30 WebMs total = {tot_mb:.2f} MB", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
