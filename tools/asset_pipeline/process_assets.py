"""
Automated Chibigurumi asset post-processing pipeline for Fujita Kotone (casl-0000).

Pipeline stages per image:
  1. Auto-detect studio backdrop color from the 4 corners (supports pure magenta #FF00FF,
     pure white #FFFFFF, or pure chroma green #00FF00).
  2. Border-connected flood fill (via scipy.ndimage.label) so interior regions sharing similar
     hues (e.g. Kotone's mint-aqua jacket or cream panels) are strictly protected.
  3. Soft alpha edge feathering + targeted border-color despill to eliminate color fringe
     around plush felt silhouettes without shifting mint/yellow/blush interior colors.
  4. Tight alpha crop -> consistent height scaling & bottom groundline alignment onto a
     square transparent canvas (default 512x512, groundline at 92% height) so switching
     actions never causes position or scale jitter.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import numpy as np
from PIL import Image
from scipy import ndimage


class IsnetAnimeGuard:
    """Optional GPU-accelerated IS-Net Anime ONNX semantic body guard.
    Protects 100% of character interior (purple skirt, lilac jacket, pink 'Spring' text,
    cheek blush) while helping clear residual pink clouds/curtains outside the body."""

    def __init__(self, model_path: Path):
        self.model_path = Path(model_path)
        # Preload PyTorch CUDA/cuDNN DLLs on Windows so ONNX Runtime CUDAExecutionProvider activates
        try:
            import torch
            torch_lib = Path(torch.__file__).parent / "lib"
            if torch_lib.exists():
                if hasattr(os, "add_dll_directory"):
                    os.add_dll_directory(str(torch_lib))
                os.environ["PATH"] = str(torch_lib) + os.pathsep + os.environ.get("PATH", "")
        except Exception:
            pass
        import onnxruntime as ort
        ort.set_default_logger_severity(3)
        if hasattr(ort, "preload_dlls"):
            try:
                ort.preload_dlls()
            except Exception:
                pass
        opts = ort.SessionOptions()
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
        self.sess = ort.InferenceSession(
            str(self.model_path),
            sess_options=opts,
            providers=["CUDAExecutionProvider", "CPUExecutionProvider"],
        )
        inp = self.sess.get_inputs()[0]
        self.in_name = inp.name
        self.in_dtype = np.float16 if "float16" in inp.type else np.float32
        self.mean = np.array((0.485, 0.456, 0.406), dtype=np.float32).reshape(1, 1, 3)
        self.size = (1024, 1024)
        self.providers = self.sess.get_providers()

    @classmethod
    def try_load(cls, spec: str | Path | None = "auto") -> "IsnetAnimeGuard | None":
        if spec is None or str(spec).lower() in ("none", "off", "false", ""):
            return None
        path = (Path.home() / ".u2net" / "isnet-anime.onnx") if str(spec).lower() == "auto" else Path(spec)
        try:
            if not path.exists():
                return None
            return cls(path)
        except Exception:
            return None

    def predict_alpha(self, rgb_u8: np.ndarray) -> np.ndarray:
        h, w, _ = rgb_u8.shape
        im = Image.fromarray(rgb_u8, mode="RGB").resize(self.size, Image.Resampling.LANCZOS)
        arr = np.asarray(im, dtype=np.float32)
        arr = arr / max(float(arr.max()), 1e-6)
        arr = arr - self.mean
        x = np.transpose(arr, (2, 0, 1))[None, ...].astype(self.in_dtype)
        pred = self.sess.run(None, {self.in_name: x})[0][0, 0].astype(np.float32)
        mi, ma = float(pred.min()), float(pred.max())
        pred = (pred - mi) / (ma - mi) if ma > mi + 1e-6 else np.zeros_like(pred)
        mask = Image.fromarray(np.clip(pred * 255.0, 0, 255).astype(np.uint8), mode="L")
        mask = mask.resize((w, h), Image.Resampling.LANCZOS)
        return np.asarray(mask, dtype=np.float32)


def rgb_to_hsv_np(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Vectorized RGB (0..255 float32) -> HSV (H in 0..360, S in 0..1, V in 0..1)."""
    r = rgb[..., 0] / 255.0
    g = rgb[..., 1] / 255.0
    b = rgb[..., 2] / 255.0
    mx = np.maximum(np.maximum(r, g), b)
    mn = np.minimum(np.minimum(r, g), b)
    delta = mx - mn

    h = np.zeros_like(mx)
    nz = delta > 1e-6
    r_max = nz & (mx == r)
    g_max = nz & (mx == g)
    b_max = nz & (mx == b)

    h[r_max] = (60.0 * (((g[r_max] - b[r_max]) / delta[r_max]) % 6.0))
    h[g_max] = (60.0 * (((b[g_max] - r[g_max]) / delta[g_max]) + 2.0))
    h[b_max] = (60.0 * (((r[b_max] - g[b_max]) / delta[b_max]) + 4.0))

    s = np.where(mx > 1e-6, delta / np.maximum(mx, 1e-6), 0.0)
    return h, s, mx


def sample_border_color(rgb: np.ndarray) -> np.ndarray:
    """Samples median RGB from 16x16 patches at all 4 image corners."""
    h, w, _ = rgb.shape
    patch = max(4, min(16, h // 20, w // 20))
    corners = np.concatenate([
        rgb[:patch, :patch].reshape(-1, 3),
        rgb[:patch, -patch:].reshape(-1, 3),
        rgb[-patch:, :patch].reshape(-1, 3),
        rgb[-patch:, -patch:].reshape(-1, 3),
    ], axis=0)
    return np.median(corners, axis=0).astype(np.float32)


def classify_backdrop(bg_rgb: np.ndarray) -> str:
    """Identifies backdrop family: 'magenta', 'green', 'white', or 'solid'."""
    h, s, v = rgb_to_hsv_np(bg_rgb.reshape(1, 1, 3))
    hue, sat, val = float(h[0, 0]), float(s[0, 0]), float(v[0, 0])
    mag_ex = max(0.0, float(min(bg_rgb[0], bg_rgb[2]) - bg_rgb[1]))
    if sat < 0.14 and val > 0.82:
        return "white"
    if (sat > 0.35 and 275.0 <= hue <= 345.0 and mag_ex >= 45.0) or (sat > 0.45 and 275.0 <= hue <= 335.0):
        return "magenta"
    if sat > 0.45 and 80.0 <= hue <= 150.0:
        return "green"
    return "solid"


def _dilate_edge_rgb(rgb: np.ndarray, alpha: np.ndarray, iterations: int = 2) -> np.ndarray:
    """Extends opaque foreground RGB 2px into alpha==0 border and zeroes far transparent RGB.
    Prevents both magenta and dark chroma bleed during VP9 yuva420p 2x2 subsampling."""
    out = rgb.copy()
    valid = alpha > 16.0
    zero_all = alpha <= 0.0
    out[zero_all] = 0.0
    cur_valid = valid.copy()
    for _ in range(iterations):
        # Simple 4-neighbor average from valid pixels into adjacent invalid pixels
        ring = ndimage.binary_dilation(cur_valid, iterations=1) & (~cur_valid)
        if not np.any(ring):
            break
        acc = np.zeros_like(out)
        cnt = np.zeros(alpha.shape, dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            shifted_v = np.roll(cur_valid, shift=(dy, dx), axis=(0, 1))
            if dy == 1:
                shifted_v[0, :] = False
            elif dy == -1:
                shifted_v[-1, :] = False
            if dx == 1:
                shifted_v[:, 0] = False
            elif dx == -1:
                shifted_v[:, -1] = False
            shifted_rgb = np.roll(out, shift=(dy, dx), axis=(0, 1))
            m = ring & shifted_v
            if np.any(m):
                acc[m] += shifted_rgb[m]
                cnt[m] += 1.0
        upd = ring & (cnt > 0)
        if np.any(upd):
            out[upd] = acc[upd] / cnt[upd, None]
            cur_valid |= upd
    return out


def remove_backdrop(
    rgba: np.ndarray,
    tolerance: float = 42.0,
    neural_guard: IsnetAnimeGuard | None = None,
    neural_alpha: np.ndarray | None = None,
) -> tuple[np.ndarray, dict]:
    """
    Removes solid studio backdrop via outline-protected multi-stage flood fill + despill.
    If the image already has a meaningful transparent border (>80% alpha==0 in corners),
    keeps its existing alpha cleanly.
    """
    h, w, _ = rgba.shape
    existing_alpha = rgba[..., 3]
    corner_alpha = np.concatenate([
        existing_alpha[:8, :8].ravel(),
        existing_alpha[:8, -8:].ravel(),
        existing_alpha[-8:, :8].ravel(),
        existing_alpha[-8:, -8:].ravel(),
    ])
    if np.mean(corner_alpha < 10) > 0.80:
        return rgba.copy(), {"mode": "existing_alpha", "bg_rgb": None}

    rgb = rgba[..., :3].astype(np.float32)
    bg_rgb = sample_border_color(rgb)
    bg_kind = classify_backdrop(bg_rgb)

    dist = np.linalg.norm(rgb - bg_rgb.reshape(1, 1, 3), axis=2)

    if bg_kind == "magenta":
        # v6.3 Outline-Barrier + Prop-Preserving + Clean-ZZZ Magenta Keyer for Kotone (casl-0000):
        #   - Strictly shields Kotone's dark ink outline (luma < 150, excluding bright lavender bloom),
        #     warm peach skin/blush (G >= B), purple plaid skirt, AND lilac jacket stripe (on-body only).
        #   - Pass 1 removes true studio magenta & striped purple curtains + enclosed pure-magenta pockets.
        #   - Stage 2b discovers & shields genuine floating/luminous props (music notes, stars, sparkles,
        #     warm pink hearts, lavender ghost, thought clouds, burst lines) while isolating un-outlined
        #     cyan ZZZ components so their magenta-blended purple bloom halo is stripped cleanly.
        #   - Pass 2 expands outside sealed body & protected props into rosy blush clouds (shy_blush)
        #     and additive white-pink glow halos without ever leaking into face, skirt, sleeves, or props.
        #   - Stage 5 & 6c-3 drop ground shadows & un-outlined pink fluff while keeping all protected props.
        #   - Stage 6 applies smooth AA, green-channel un-premultiplication for luminous props, cyan core
        #     RGB repair for ZZZ, magenta despill for body contours, and 2px RGB edge-bleed for yuva420p.
        if neural_alpha is None and neural_guard is not None:
            neural_alpha = neural_guard.predict_alpha(rgba[..., :3])

        hue, sat, val = rgb_to_hsv_np(rgb)
        r_ch, g_ch, b_ch = rgb[..., 0], rgb[..., 1], rgb[..., 2]
        luma = 0.299 * r_ch + 0.587 * g_ch + 0.114 * b_ch

        bg_g = float(bg_rgb[1])
        bg_mag_ex = max(0.0, float(min(bg_rgb[0], bg_rgb[2]) - bg_rgb[1]))
        mag_excess = np.maximum(0.0, np.minimum(r_ch, b_ch) - g_ch)
        pink_excess = np.maximum(0.0, 0.5 * (r_ch + b_ch) - g_ch)
        in_mag_hue = (hue >= 278.0) & (hue <= 348.0)
        # Cool-pink / magenta ONLY (strictly requires B > G + 3, never warm peach skin/blush where G >= B)
        in_cool_pink = (hue >= 278.0) & (hue <= 355.0) & (b_ch > g_ch + 3.0) & (r_ch > g_ch + 6.0)

        # Stage 1: Dark ink outline & solid garment shield
        # Exclude bright lavender-blue glow bloom (B >= 165, B > G + 25, V >= 0.65) from dark_ink so
        # glowing cyan ZZZ's magenta-blended purple halo is never mistaken for dark outline ink.
        lavender_halo_not_ink = (b_ch >= 165.0) & (b_ch > g_ch + 25.0) & (val >= 0.65)
        dark_ink = (
            (luma < 150.0)
            & (mag_excess < 52.0)
            & (~(in_mag_hue & (sat > 0.50) & (mag_excess > 40.0)))
            & (~lavender_halo_not_ink)
        )
        strict_dark_ink = dark_ink & (val < 0.58)
        solid_non_pink = (
            ((hue >= 10.0) & (hue <= 265.0) & (sat >= 0.12))
            | ((r_ch > g_ch) & (g_ch >= b_ch - 2.0))
        )
        garment_purple_lilac_raw = (
            (hue >= 255.0) & (hue <= 316.0)
            & (sat <= 0.46) & (val <= 0.83)
            & (mag_excess <= 48.0) & (dist >= 98.0)
            & ((r_ch - b_ch) <= 18.0)
        )
        # Restrict garment purple/lilac protection to character body when neural_alpha is present
        # so detached purple glow halos (e.g. sleep_loop ZZZ) are never protected as lilac fabric.
        garment_purple_lilac = (
            garment_purple_lilac_raw & (neural_alpha >= 45.0)
            if neural_alpha is not None
            else garment_purple_lilac_raw
        )
        # Strict neutral/brown ink (never confuses reddish-magenta glow wisps luma~135..148 with brown ink)
        neutral_dark_ink = dark_ink & (~((hue >= 295.0) & (hue <= 355.0) & (mag_excess >= 22.0) & (sat >= 0.26) & (~garment_purple_lilac)))
        ink_barrier = ndimage.binary_dilation(dark_ink, iterations=1)
        body_barrier = ink_barrier | solid_non_pink | garment_purple_lilac

        # Stage 2: Pass 1 — strict studio magenta & purple curtain flood fill
        strict_bg = (
            (dist <= max(tolerance * 1.62, 68.0))
            | (in_mag_hue & (sat >= 0.48) & (val >= 0.42) & (mag_excess >= 68.0))
            | (in_mag_hue & (sat >= 0.38) & (val >= 0.42) & (mag_excess >= 55.0) & (dist <= 105.0))
        )
        strict_bg = strict_bg & (~dark_ink) & (~garment_purple_lilac)

        lbl1, _ = ndimage.label(strict_bg)
        border_ids = set(np.unique(np.concatenate([
            lbl1[0, :], lbl1[-1, :], lbl1[:, 0], lbl1[:, -1]
        ])))
        # Enclosed pure-magenta / curtain pockets (safe margin above skirt max mag_excess=41 & lilac max=42)
        pocket_mag_thr = max(72.0, min(100.0, bg_mag_ex * 0.72))
        pure_pocket = (
            (in_mag_hue & (sat >= 0.54) & (val >= 0.50) & (mag_excess >= pocket_mag_thr))
            | (in_mag_hue & (sat >= 0.42) & (val >= 0.68) & (mag_excess >= 62.0))
            | ((dist <= 42.0) & (mag_excess >= 62.0) & (sat >= 0.46))
        )
        if np.any(pure_pocket):
            border_ids.update(np.unique(lbl1[pure_pocket]))
        border_ids.discard(0)
        if not border_ids:
            return rgba.copy(), {"mode": bg_kind, "bg_rgb": [round(float(c), 1) for c in bg_rgb], "removed_ratio": 0.0}
        bg_mask = np.isin(lbl1, list(border_ids))

        # Stage 2b: Prop Discovery & Classification BEFORE pink-cloud flood
        # Protects genuine floating/luminous props (music notes, stars, sparkles, warm pink hearts,
        # lavender ghost, thought clouds, burst lines) while cleanly isolating shy_blush's huge
        # body-hugging rosy cloud and un-outlined cyan ZZZ components whose purple bloom must be cut.
        prop_heart_mask = np.zeros((h, w), dtype=bool)
        prop_luminous_mask = np.zeros((h, w), dtype=bool)
        prop_ghost_mask = np.zeros((h, w), dtype=bool)
        prop_zzz_cyan_mask = np.zeros((h, w), dtype=bool)

        rosy_cloud = (
            (hue >= 316.0) & (hue <= 355.0)
            & ((r_ch - b_ch) >= 16.0) & (b_ch > g_ch + 3.0)
            & (val >= 0.66) & (pink_excess >= 12.0)
        )
        is_shy_blush_frame = False
        if neural_alpha is not None:
            if int(np.sum((~bg_mask) & (neural_alpha < 30.0) & rosy_cloud)) >= 6000:
                is_shy_blush_frame = True
        else:
            if int(np.sum((~bg_mask) & (~body_barrier) & rosy_cloud)) >= 8000:
                is_shy_blush_frame = True

        # Stage 2b-0: Detect un-outlined Cyan ZZZ regions outside the character body
        # (handles ZZZ cleanly even when a small Z's purple bloom briefly touches Kotone's ahoge).
        ext_non_body = (~bg_mask) & (neural_alpha < 45.0) if neural_alpha is not None else (~bg_mask)
        if np.any(ext_non_body):
            ez_lbl, ez_n = ndimage.label(ext_non_body)
            ez_sizes = np.bincount(ez_lbl.ravel())
            ez_sizes[0] = 0
            ez_slices = ndimage.find_objects(ez_lbl)
            ez_main = int(np.argmax(ez_sizes)) if neural_alpha is None else -1
            for cid in range(1, ez_n + 1):
                if cid == ez_main:
                    continue
                sz = int(ez_sizes[cid])
                if sz < 25:
                    continue
                sl = ez_slices[cid - 1]
                cm = (ez_lbl[sl] == cid)
                c_h = hue[sl][cm]
                c_r = r_ch[sl][cm]
                c_g = g_ch[sl][cm]
                c_b = b_ch[sl][cm]
                c_v = val[sl][cm]
                cyan_cnt = int(np.sum((c_h >= 170.0) & (c_h <= 235.0) & (c_g > c_r + 8.0) & (c_b > c_r + 20.0) & (c_v >= 0.65)))
                s_ink_ratio = float(np.mean(strict_dark_ink[sl][cm]))
                if (cyan_cnt >= 10 and (cyan_cnt / sz) >= 0.12) and (s_ink_ratio < 0.08):
                    prop_zzz_cyan_mask[sl] |= cm

        # Stage 2b-1: Classify components in ~bg_mask (attached bright hearts + all detached props)
        s2_lbl, s2_n = ndimage.label(~bg_mask)
        if s2_n >= 1:
            s2_sizes = np.bincount(s2_lbl.ravel())
            s2_sizes[0] = 0
            s2_main_id = int(np.argmax(s2_sizes))
            s2_slices = ndimage.find_objects(s2_lbl)

            # Check for a compact bright pink heart briefly touching the main body (e.g. blown kiss leaving hand)
            if not is_shy_blush_frame:
                ext_mask = (~bg_mask) & (~body_barrier)
                if neural_alpha is not None:
                    ext_mask = ext_mask & (neural_alpha < 45.0)
                att_heart_cand = ext_mask & (s2_lbl == s2_main_id) & (
                    (
                        (r_ch >= 228.0) & (g_ch >= 132.0) & (b_ch >= 188.0)
                        & ((r_ch - b_ch) >= 10.0) & ((r_ch - b_ch) <= 55.0)
                        & (val >= 0.90) & (dist >= 122.0) & (hue >= 302.0) & (hue <= 340.0)
                    )
                    | (
                        (g_ch >= max(195.0, bg_g + 165.0)) & (val >= 0.92) & (dist >= 165.0)
                    )
                )
                if np.any(att_heart_cand):
                    ah_lbl, ah_n = ndimage.label(att_heart_cand)
                    ah_sizes = np.bincount(ah_lbl.ravel())
                    ah_sizes[0] = 0
                    ah_slices = ndimage.find_objects(ah_lbl)
                    for cid in range(1, ah_n + 1):
                        sz = int(ah_sizes[cid])
                        if 250 <= sz <= 6500:
                            sl = ah_slices[cid - 1]
                            cm = (ah_lbl[sl] == cid)
                            if float(np.percentile(r_ch[sl][cm], 50)) >= 238.0 and float(np.percentile(g_ch[sl][cm], 90)) >= 175.0:
                                prop_heart_mask[sl] |= cm

            for cid in range(1, s2_n + 1):
                if cid == s2_main_id:
                    continue
                sz = int(s2_sizes[cid])
                if sz < 8:
                    continue
                sl = s2_slices[cid - 1]
                cm = (s2_lbl[sl] == cid)
                if np.any(prop_zzz_cyan_mask[sl] & cm):
                    continue

                c_r = r_ch[sl][cm]
                c_g = g_ch[sl][cm]
                c_b = b_ch[sl][cm]
                c_h = hue[sl][cm]
                c_s = sat[sl][cm]
                c_v = val[sl][cm]
                c_dist = dist[sl][cm]

                p90_v = float(np.percentile(c_v, 90))
                p90_r = float(np.percentile(c_r, 90))
                p90_g = float(np.percentile(c_g, 90))
                p50_g = float(np.percentile(c_g, 50))
                p50_v = float(np.percentile(c_v, 50))
                p50_dist = float(np.percentile(c_dist, 50))
                p90_dist = float(np.percentile(c_dist, 90))
                p50_rb = float(np.percentile(c_r - c_b, 50))
                p50_h = float(np.percentile(c_h, 50))

                # Lavender-white Ghost (e.g. balance_5 soul) — detached, bright, B > R + 12, high G & dist
                if (
                    sz >= 250
                    and p50_rb <= -12.0
                    and p50_v >= 0.82
                    and p50_g >= 145.0
                    and p50_dist >= 125.0
                    and (245.0 <= p50_h <= 290.0)
                ):
                    keep_g = cm & (((g_ch[sl] >= 128.0) & (dist[sl] >= 115.0)) | dark_ink[sl])
                    prop_ghost_mask[sl] |= keep_g
                    continue

                # Warm Pink Hearts (happy_pat, idol_wink_kiss) — detached, compact solid pink heart (sz >= 400, sat >= 0.28)
                # (Smaller <400px sparkles fall through to luminous white/gold sparkles so their edges un-premultiply cleanly!)
                if (
                    (not is_shy_blush_frame)
                    and sz >= 400
                    and p90_r >= 242.0
                    and p90_v >= 0.95
                    and p50_g >= 128.0
                    and p50_dist >= 118.0
                    and p50_rb >= 16.0
                    and float(np.percentile(c_s, 50)) >= 0.28
                    and (305.0 <= p50_h <= 345.0)
                ):
                    keep_h = cm & (g_ch[sl] >= 115.0) & (dist[sl] >= 110.0)
                    prop_heart_mask[sl] |= keep_h
                    continue

                # Bright Luminous White / Pastel / Gold Props (music notes, stars, sparkles, burst lines, thought clouds)
                gold_ratio = float(np.mean((c_h >= 18.0) & (c_h <= 75.0) & (c_s >= 0.16) & (c_v >= 0.70)))
                is_bright_sparkle_or_note = (
                    (p90_v >= 0.89 and p90_g >= max(145.0, bg_g + 120.0) and p90_dist >= 132.0 and sz >= 10)
                    or (gold_ratio >= 0.25 and p90_v >= 0.78 and sz >= 10)
                )
                if is_bright_sparkle_or_note:
                    keep_l = cm & (
                        ((g_ch[sl] >= max(118.0, bg_g + 100.0)) & (dist[sl] >= 108.0) & (val[sl] >= 0.80))
                        | ((hue[sl] >= 18.0) & (hue[sl] <= 75.0) & (sat[sl] >= 0.16) & (val[sl] >= 0.65))
                        | dark_ink[sl]
                    )
                    prop_luminous_mask[sl] |= keep_l
                    continue

        # Also protect pure bright white/gold light ribbons attached to body (e.g. glowstick trails)
        attached_bright_core = (
            (~bg_mask)
            & (g_ch >= max(205.0, bg_g + 175.0))
            & (val >= 0.92)
            & (sat <= 0.22)
            & (dist >= 175.0)
            & ((r_ch - b_ch) <= 18.0)
        )
        prop_luminous_mask |= attached_bright_core
        protected_prop = prop_heart_mask | prop_luminous_mask | prop_ghost_mask

        # Stage 3: Pass 2 — outline-blocked rosy pink cloud & additive white-pink glow flood
        pink_cloud_or_glow = (
            (~body_barrier)
            & (~protected_prop)
            & (~prop_zzz_cyan_mask)
            & (
                rosy_cloud
                | (in_cool_pink & (val >= 0.83) & (sat >= 0.05) & (pink_excess >= 10.0))
                | (in_mag_hue & (val >= 0.38) & (mag_excess >= 48.0) & (dist <= 112.0))
            )
        )
        expand_region = bg_mask | pink_cloud_or_glow
        lbl2, _ = ndimage.label(expand_region)
        seed_ids = set(np.unique(lbl2[bg_mask]))
        seed_ids.discard(0)
        bg_pass2 = np.isin(lbl2, list(seed_ids)) if seed_ids else bg_mask

        # If this frame had a large rosy pink cloud outside the character (e.g. shy_blush),
        # also clear tiny enclosed rosy-cloud pockets trapped between chin/braids/hood!
        rosy_removed = int(np.sum((bg_pass2 & (~bg_mask)) & rosy_cloud))
        if rosy_removed >= 1500:
            trapped_rosy = (
                (~body_barrier) & (~protected_prop) & (hue >= 322.0) & (hue <= 352.0)
                & ((r_ch - b_ch) >= 28.0) & (b_ch > g_ch + 8.0)
                & (val >= 0.82) & (sat >= 0.22)
            )
            if np.any(trapped_rosy):
                trapped_ids = set(np.unique(lbl2[trapped_rosy]))
                trapped_ids.discard(0)
                if trapped_ids:
                    bg_pass2 = bg_pass2 | np.isin(lbl2, list(trapped_ids))
        bg_mask = bg_pass2

        # Stage 3b: Strip purple/magenta bloom halo from un-outlined Cyan ZZZ components
        zzz_clean_core = np.zeros((h, w), dtype=bool)
        if np.any(prop_zzz_cyan_mask):
            zzz_purple_halo = prop_zzz_cyan_mask & (
                (r_ch > g_ch + 2.0)
                | (hue > 238.0)
                | (mag_excess > 4.0)
                | (g_ch < 148.0)
            )
            bg_mask = bg_mask | zzz_purple_halo
            zzz_clean_core = prop_zzz_cyan_mask & (~zzz_purple_halo)
            # Drop tiny (<45 px) fading fragments left after stripping the purple halo (solid Z letters are 300..2000px)
            if np.any(zzz_clean_core):
                zl, zn = ndimage.label(zzz_clean_core)
                zsizes = np.bincount(zl.ravel())
                zsizes[0] = 0
                small_z_ids = [cid for cid in range(1, zn + 1) if zsizes[cid] < 45]
                if small_z_ids:
                    small_z_mask = np.isin(zl, small_z_ids)
                    bg_mask = bg_mask | small_z_mask
                    zzz_clean_core = zzz_clean_core & (~small_z_mask)

        # Stage 4: Peel 1-2px magenta/pink halo pixels directly touching bg_mask (never dark_ink, garment, or protected props)
        for _ in range(2):
            near_1 = ndimage.binary_dilation(bg_mask, iterations=1) & (~bg_mask)
            peel = near_1 & (~dark_ink) & (~garment_purple_lilac) & (~solid_non_pink) & (~protected_prop) & (~zzz_clean_core) & (
                (in_mag_hue & (mag_excess >= 32.0) & (sat >= 0.24))
                | (in_cool_pink & (val >= 0.72) & (pink_excess >= 20.0))
            )
            if not np.any(peel):
                break
            bg_mask = bg_mask | peel

        # Stage 5: Remove detached floating junk (ground shadows, tiny pink specks, un-outlined pink fluff)
        # while strictly keeping valid detached props (Zzz, music notes, hearts, coins, ghost, thought clouds, stars).
        fg_labeled, n_fg = ndimage.label(~bg_mask)
        if n_fg > 1:
            sizes = np.bincount(fg_labeled.ravel())
            sizes[0] = 0
            main_id = int(np.argmax(sizes))
            slices = ndimage.find_objects(fg_labeled)
            for cid in range(1, n_fg + 1):
                if cid == main_id:
                    continue
                sz = int(sizes[cid])
                if sz == 0:
                    continue
                sl = slices[cid - 1]
                comp = (fg_labeled[sl] == cid)
                if np.any((protected_prop[sl] | zzz_clean_core[sl]) & comp):
                    if sz < 7:
                        bg_mask[sl] |= comp
                    continue

                c_hue = hue[sl][comp]
                c_sat = sat[sl][comp]
                c_val = val[sl][comp]
                c_pink = pink_excess[sl][comp]
                c_ink = dark_ink[sl][comp]
                ink_ratio = float(np.mean(c_ink))
                mean_pink = float(np.mean(c_pink))

                if sz < 20 and ink_ratio < 0.15:
                    bg_mask[sl] |= comp
                    continue

                in_mag_ratio = float(np.mean((c_hue >= 275.0) & (c_hue <= 350.0)))
                if in_mag_ratio > 0.65 and mean_pink > 18.0 and sz < 3500:
                    bg_mask[sl] |= comp
                    continue

                is_thought_cloud = (float(np.mean(c_val)) > 0.84) and (mean_pink < 8.0) and (sz >= 60)
                is_gold_star = (float(np.mean((c_hue >= 22.0) & (c_hue <= 72.0) & (c_sat >= 0.18))) > 0.35) and (sz >= 25)
                has_ink_outline = (ink_ratio >= 0.05) and (float(np.sum(c_ink)) >= 12)
                if (not has_ink_outline) and (not is_thought_cloud) and (not is_gold_star):
                    if mean_pink >= 6.0 or sz < 150:
                        bg_mask[sl] |= comp
                        continue

        # Stage 6: Soft anti-aliased alpha strictly on 2px outer rim + optional IS-Net Anime semantic guard
        alpha = np.where(bg_mask, 0.0, 255.0).astype(np.float32)
        rim_1 = ndimage.binary_dilation(bg_mask, iterations=1) & (~bg_mask)
        rim_2 = ndimage.binary_dilation(bg_mask, iterations=2) & (~bg_mask)

        is_bleed_rim = rim_2 & (~garment_purple_lilac) & (~solid_non_pink) & (~protected_prop) & in_cool_pink & (pink_excess > 10.0)
        edge_alpha = np.clip(1.0 - (pink_excess - 10.0) / 48.0, 0.0, 1.0) * 255.0
        edge_alpha = np.where(dark_ink, np.maximum(edge_alpha, 150.0), edge_alpha)
        alpha = np.where(is_bleed_rim, np.minimum(alpha, edge_alpha), alpha)

        # Smooth coverage ramps on outer 2px rims of luminous notes/sparkles, pink hearts, ghost, and cyan ZZZ
        if np.any(prop_luminous_mask):
            lum_rim = rim_2 & prop_luminous_mask & (~dark_ink)
            lum_a = np.clip((g_ch - (bg_g + 95.0)) / 110.0, 0.08, 1.0) * 255.0
            alpha = np.where(lum_rim, np.minimum(alpha, lum_a), alpha)
        if np.any(prop_heart_mask):
            h_rim = rim_2 & prop_heart_mask
            h_a = np.clip((g_ch - 108.0) / 36.0, 0.20, 1.0) * 255.0
            alpha = np.where(h_rim, np.minimum(alpha, h_a), alpha)
        if np.any(prop_ghost_mask):
            g_rim = rim_2 & prop_ghost_mask & (~dark_ink)
            g_a = np.clip((g_ch - 122.0) / 42.0, 0.20, 1.0) * 255.0
            alpha = np.where(g_rim, np.minimum(alpha, g_a), alpha)
        if np.any(zzz_clean_core):
            z_rim = rim_2 & zzz_clean_core
            z_a = np.clip((g_ch - r_ch + 4.0) / 30.0, 0.22, 1.0) * 255.0
            alpha = np.where(z_rim, np.minimum(alpha, z_a), alpha)

        blurred_alpha = ndimage.gaussian_filter(alpha, sigma=0.45)
        alpha = np.where(rim_1, np.minimum(alpha, blurred_alpha), alpha)
        alpha = np.where(alpha < 14.0, 0.0, alpha)

        # Stage 6b: Bidirectional IS-Net Anime Semantic Fusion (when enabled)
        #   1) BODY SHIELD: Confident anime body (isnet >= 190) that is NOT pure studio magenta
        #      is guaranteed opaque foreground (protects purple skirt, lilac sleeves, pink 'Spring' text, blush).
        #   2) RESIDUAL CLEANER: Confident background (isnet <= 45) that is cool-pink/magenta haze
        #      (and NOT solid non-pink/ink/protected_prop/clean_zzz) is zeroed cleanly.
        body_interior = np.zeros((h, w), dtype=bool)
        strict_crevice_mag = (
            (r_ch > 145.0) & (b_ch > 145.0) & (g_ch < 105.0)
            & ((r_ch - g_ch) > 52.0) & ((b_ch - g_ch) > 52.0)
            & (np.abs(r_ch - b_ch) < 55.0)
            & (~garment_purple_lilac)
        )

        if neural_alpha is not None:
            unambiguous_bg_mag = (
                strict_crevice_mag
                | (in_mag_hue & (sat >= 0.50) & (val >= 0.45) & (mag_excess >= max(68.0, min(95.0, bg_mag_ex * 0.68))))
                | ((dist <= 45.0) & (mag_excess >= 62.0) & (sat >= 0.46))
            ) & (~garment_purple_lilac)
            # 1) Body shield
            body_shield = (neural_alpha >= 190.0) & (~unambiguous_bg_mag)
            alpha = np.where(body_shield, np.maximum(alpha, neural_alpha), alpha)
            # Track strict interior (eroded by 2px) so despill never touches pink 'Spring' lettering or blush!
            body_interior = ndimage.binary_erosion(body_shield, iterations=2)

            # 2) Residual pink/magenta background cleaner where IS-Net says background (<= 45)
            is_residual_pink = (
                (neural_alpha <= 45.0)
                & (~neutral_dark_ink)
                & (~solid_non_pink)
                & (~garment_purple_lilac)
                & (~protected_prop)
                & (~zzz_clean_core)
                & (
                    (in_cool_pink & (pink_excess >= 10.0))
                    | (in_mag_hue & (mag_excess >= 18.0) & (sat >= 0.16))
                )
            )
            alpha = np.where(is_residual_pink, 0.0, alpha)

        # Stage 6c-1: Forced punch-out of enclosed high-confidence magenta crevices + directly
        # connected glow-tinted magenta pockets (e.g. coin_sparkle golden glow over magenta triangle),
        # with 1px feathered transition. Strictly preserves dark ink, mint jacket, purple skirt, lilac, blush, props.
        crevice_rim_2 = np.zeros((h, w), dtype=bool)
        if np.any(strict_crevice_mag):
            glow_crevice_cand = (
                strict_crevice_mag
                | (
                    (~neutral_dark_ink) & (~solid_non_pink) & (~garment_purple_lilac) & (~protected_prop)
                    & (
                        (
                            (hue >= 296.0) & (hue <= 345.0)
                            & (r_ch > 142.0) & (b_ch > 132.0) & (g_ch < 185.0)
                            & (mag_excess >= 20.0) & (pink_excess >= 26.0)
                            & (np.abs(r_ch - b_ch) < 62.0)
                        )
                        | (
                            (hue >= 286.0) & (hue <= 336.0)
                            & (r_ch > 115.0) & (b_ch > 110.0) & (g_ch < 110.0)
                            & (mag_excess >= 32.0)
                            & (np.abs(r_ch - b_ch) < 52.0)
                        )
                    )
                )
            )
            c_lbl, _ = ndimage.label(glow_crevice_cand)
            c_seeds = set(np.unique(c_lbl[strict_crevice_mag]))
            c_seeds.discard(0)
            crevice_cut = strict_crevice_mag | (np.isin(c_lbl, list(c_seeds)) if c_seeds else np.zeros((h, w), dtype=bool))
            alpha = np.where(crevice_cut, 0.0, alpha)

            # 1px feathered transition around punched-out crevices
            crevice_rim = ndimage.binary_dilation(crevice_cut, iterations=1) & (~crevice_cut) & (alpha > 0.0)
            crevice_rim_2 = ndimage.binary_dilation(crevice_cut, iterations=2) & (~crevice_cut) & (alpha > 0.0)
            if np.any(crevice_rim):
                feather_a = ndimage.gaussian_filter(alpha, sigma=0.55)
                rim_mag_atten = np.clip(1.0 - np.maximum(0.0, mag_excess - 12.0) / 38.0, 0.0, 1.0)
                target_a = np.where(
                    neutral_dark_ink,
                    np.minimum(alpha, np.maximum(feather_a, 160.0)),
                    np.minimum(alpha, feather_a * rim_mag_atten),
                )
                alpha = np.where(crevice_rim, target_a, alpha)
                alpha = np.where(alpha < 14.0, 0.0, alpha)

        # Post-fusion 3-pass peel of magenta wisps/fringes directly touching transparent boundary
        for _ in range(3):
            outer_touch = ndimage.binary_dilation(alpha < 14.0, iterations=1) & (alpha >= 14.0)
            wisp_peel = outer_touch & (~neutral_dark_ink) & (~garment_purple_lilac) & (~solid_non_pink) & (~protected_prop) & (~zzz_clean_core) & (
                (in_mag_hue & (mag_excess >= 26.0) & (sat >= 0.24))
                | ((alpha < 225.0) & in_cool_pink & (mag_excess >= 20.0) & (sat >= 0.20))
            )
            if not np.any(wisp_peel):
                break
            alpha = np.where(wisp_peel, 0.0, alpha)

        # Stage 6c-3: Distant isolated low-contrast / gray-white noise & detached magenta speck cleanup
        # (strictly preserves protected_prop and clean cyan ZZZ).
        fg_post, n_post = ndimage.label(alpha >= 14.0)
        if n_post > 1:
            psizes = np.bincount(fg_post.ravel())
            psizes[0] = 0
            main_id = int(np.argmax(psizes))
            dist_to_main = ndimage.distance_transform_edt(fg_post != main_id)
            post_slices = ndimage.find_objects(fg_post)
            for cid in range(1, n_post + 1):
                if cid == main_id:
                    continue
                sz = int(psizes[cid])
                if sz == 0:
                    continue
                sl = post_slices[cid - 1]
                comp = (fg_post[sl] == cid)
                if np.any((protected_prop[sl] | zzz_clean_core[sl]) & comp):
                    if sz < 7:
                        alpha[sl] = np.where(comp, 0.0, alpha[sl])
                    continue

                min_dist = float(np.min(dist_to_main[sl][comp]))
                c_ink = dark_ink[sl][comp]
                ink_px = int(np.sum(c_ink))
                ink_ratio = float(ink_px) / max(1, sz)
                c_hue = hue[sl][comp]
                c_sat = sat[sl][comp]
                c_val = val[sl][comp]
                c_a = alpha[sl][comp]
                c_mag = mag_excess[sl][comp]
                mean_sat = float(np.mean(c_sat))
                p90_val = float(np.percentile(c_val, 90))
                mean_a = float(np.mean(c_a))
                mean_mag = float(np.mean(c_mag))
                gold_ratio = float(np.mean((c_hue >= 18.0) & (c_hue <= 72.0) & (c_sat >= 0.18)))

                has_ink = (ink_ratio >= 0.04 and ink_px >= 10) or (sz >= 220)
                is_vivid_fx = (
                    (mean_sat >= 0.20 and p90_val >= 0.72 and sz >= 22)
                    or (gold_ratio >= 0.30 and sz >= 24)
                )

                drop_comp = False
                if min_dist > 24.0:
                    if (not has_ink) and (not is_vivid_fx) and (sz < 130):
                        drop_comp = True
                    elif (not has_ink) and (mean_a < 185.0) and (mean_sat < 0.22) and (sz < 160):
                        drop_comp = True
                    elif (not has_ink) and (mean_mag > 15.0) and (sz < 180):
                        drop_comp = True
                else:
                    if (not has_ink) and (not is_vivid_fx) and (sz < 14):
                        drop_comp = True
                    elif (not has_ink) and (mean_mag > 22.0) and (sz < 95):
                        drop_comp = True

                if drop_comp:
                    alpha[sl] = np.where(comp, 0.0, alpha[sl])

        # Stage 6c-2: Prop RGB Un-premultiplication + Body Contour Magenta Despill
        out_rgb = rgb.copy()

        # 1) Luminous notes / stars / sparkles / burst lines: un-premultiply magenta-tinted edges into
        # pure crisp white or golden yellow so ZERO pink outlines appear on pure white (#fff) backgrounds!
        if np.any(prop_luminous_mask):
            lum_active = prop_luminous_mask & (alpha > 0.0) & (~dark_ink)
            lum_bleed = lum_active & ((mag_excess > 4.0) | (pink_excess > 4.0) | (b_ch > g_ch + 2.0))
            if np.any(lum_bleed):
                cov = np.clip((g_ch - bg_g) / max(1.0, 248.0 - bg_g), 0.32, 1.0)
                unm_r = np.clip((r_ch - (1.0 - cov) * bg_rgb[0]) / cov, 0.0, 255.0)
                unm_g = np.clip((g_ch - (1.0 - cov) * bg_rgb[1]) / cov, 0.0, 255.0)
                unm_b = np.clip((b_ch - (1.0 - cov) * bg_rgb[2]) / cov, 0.0, 255.0)
                # Ensure white/neutral sparkles become pure white (R=G=B) and warm golden sparkles become pure gold (R>=G>B, never pink!)
                is_white_lum = (r_ch - b_ch) < 35.0
                max_rgb = np.maximum(np.maximum(unm_r, unm_g), unm_b)
                gold_g = np.clip(np.maximum(unm_g, unm_r * 0.93), 0.0, 255.0)
                gold_b = np.clip(np.minimum(unm_b, gold_g * 0.72), 0.0, 255.0)
                out_rgb[..., 0] = np.where(lum_bleed, np.where(is_white_lum, max_rgb, unm_r), out_rgb[..., 0])
                out_rgb[..., 1] = np.where(lum_bleed, np.where(is_white_lum, max_rgb, gold_g), out_rgb[..., 1])
                out_rgb[..., 2] = np.where(lum_bleed, np.where(is_white_lum, max_rgb, gold_b), out_rgb[..., 2])

        # 2) Clean Cyan ZZZ edge repair: replace any slight purple tint on Z rim with clean cyan core RGB
        if np.any(zzz_clean_core):
            z_active = zzz_clean_core & (alpha > 0.0)
            z_edge_tint = z_active & ((hue > 218.0) | (g_ch < r_ch + 20.0) | (alpha < 245.0))
            if np.any(z_edge_tint):
                z_core_clean = z_active & (hue >= 180.0) & (hue <= 218.0) & (g_ch >= r_ch + 22.0) & (alpha >= 245.0)
                if np.any(z_core_clean):
                    z_rgb = out_rgb.copy()
                    cur_v = z_core_clean.copy()
                    for _ in range(4):
                        ring = ndimage.binary_dilation(cur_v, iterations=1) & (~cur_v) & z_active
                        if not np.any(ring):
                            break
                        acc = np.zeros_like(z_rgb)
                        cnt = np.zeros((h, w), dtype=np.float32)
                        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                            sv = np.roll(cur_v, shift=(dy, dx), axis=(0, 1))
                            if dy == 1:
                                sv[0, :] = False
                            elif dy == -1:
                                sv[-1, :] = False
                            if dx == 1:
                                sv[:, 0] = False
                            elif dx == -1:
                                sv[:, -1] = False
                            m = ring & sv
                            if np.any(m):
                                acc[m] += np.roll(z_rgb, shift=(dy, dx), axis=(0, 1))[m]
                                cnt[m] += 1.0
                        upd = ring & (cnt > 0)
                        if np.any(upd):
                            z_rgb[upd] = acc[upd] / cnt[upd, None]
                            cur_v |= upd
                    use_z = z_edge_tint & cur_v
                    out_rgb = np.where(use_z[..., None], z_rgb, out_rgb)

        # 3) Semi-transparent & 3px body contour Magenta Despill + neighbor foreground RGB repair
        # Eliminates pink/purple halos on pure white & dark backgrounds while preserving interior & protected props.
        prop_despill_shield = prop_heart_mask | prop_luminous_mask | prop_ghost_mask | zzz_clean_core
        edge_contour = (alpha > 0.0) & (
            (alpha < 245.0)
            | ndimage.binary_dilation(alpha < 128.0, iterations=3)
        )
        min_rb = np.minimum(out_rgb[..., 0], out_rgb[..., 2])
        cur_mag_ex = np.maximum(0.0, min_rb - out_rgb[..., 1])
        is_mag_leaning = (
            ((hue >= 268.0) | (hue <= 12.0))
            & (np.abs(out_rgb[..., 0] - out_rgb[..., 2]) < 115.0)
        )
        # Only shield opaque interior garment lilac/purple from despill; semi-transparent edges
        # and freshly punched crevice rims must still be despilled so no purple fringe stays behind.
        garment_shield_despill = garment_purple_lilac & (alpha >= 235.0) & (~crevice_rim_2) & body_interior
        despill_mask = edge_contour & (~garment_shield_despill) & (~solid_non_pink) & (~prop_despill_shield) & (
            ((cur_mag_ex > 16.0) & is_mag_leaning)
            | (in_cool_pink & (pink_excess > 12.0) & ((alpha < 245.0) | (~body_interior)))
            | ((~body_interior) & in_cool_pink & (pink_excess > 6.0))
        )
        if np.any(despill_mask):
            # Build local clean foreground color estimate from nearby opaque non-magenta pixels (3px reach)
            clean_valid = (alpha >= 245.0) & (cur_mag_ex <= 18.0)
            clean_rgb = out_rgb.copy()
            cur_v = clean_valid.copy()
            for _ in range(3):
                ring = ndimage.binary_dilation(cur_v, iterations=1) & (~cur_v) & despill_mask
                if not np.any(ring):
                    break
                acc = np.zeros_like(clean_rgb)
                cnt = np.zeros((h, w), dtype=np.float32)
                for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
                    sv = np.roll(cur_v, shift=(dy, dx), axis=(0, 1))
                    if dy == 1:
                        sv[0, :] = False
                    elif dy == -1:
                        sv[-1, :] = False
                    if dx == 1:
                        sv[:, 0] = False
                    elif dx == -1:
                        sv[:, -1] = False
                    srgb = np.roll(clean_rgb, shift=(dy, dx), axis=(0, 1))
                    m = ring & sv
                    if np.any(m):
                        acc[m] += srgb[m]
                        cnt[m] += 1.0
                upd = ring & (cnt > 0)
                if np.any(upd):
                    clean_rgb[upd] = acc[upd] / cnt[upd, None]
                    cur_v |= upd

            # Neutral/green-clamped despilled color (keeps warm glowsticks golden when R > B)
            spill_rb = cur_mag_ex
            desp_r = np.clip(out_rgb[..., 0] - spill_rb * np.where(out_rgb[..., 0] > out_rgb[..., 2] + 15.0, 0.55, 1.0), 0.0, 255.0)
            desp_g = np.clip(out_rgb[..., 1] + spill_rb * 0.12, 0.0, 255.0)
            desp_b = np.clip(out_rgb[..., 2] - spill_rb, 0.0, 255.0)
            # Also tame residual cool-pink on soft semi-transparent rims
            soft_pink_rem = (alpha < 225.0) & (desp_r > desp_g + 18.0) & (out_rgb[..., 2] > out_rgb[..., 1] + 6.0)
            desp_r = np.where(soft_pink_rem, 0.55 * desp_r + 0.45 * desp_g, desp_r)
            desp_rgb = np.stack([desp_r, desp_g, desp_b], axis=2)

            # Blend gently toward local clean neighbor foreground where available, weighted by spill severity
            has_clean_nbr = cur_v & (~clean_valid)
            sev = np.clip((cur_mag_ex - 12.0) / 48.0, 0.0, 1.0)
            a_soft = np.clip((245.0 - alpha) / 200.0, 0.0, 1.0)
            nbr_w = np.where(has_clean_nbr, np.clip(0.35 + 0.45 * np.maximum(sev, a_soft), 0.0, 0.80), 0.0)[..., None]
            repaired_rgb = desp_rgb * (1.0 - nbr_w) + clean_rgb * nbr_w
            out_rgb = np.where(despill_mask[..., None], repaired_rgb, out_rgb)

            # Softly attenuate alpha of heavy-magenta semi-transparent outer haze (prevents white-bg pink glow)
            haze_atten_mask = despill_mask & (alpha < 215.0) & (cur_mag_ex > 26.0) & (~dark_ink) & (~body_interior)
            if np.any(haze_atten_mask):
                haze_fac = np.clip(1.0 - (cur_mag_ex - 26.0) / 48.0, 0.15, 1.0)
                alpha = np.where(haze_atten_mask, alpha * haze_fac, alpha)
                alpha = np.where(alpha < 14.0, 0.0, alpha)

        out_rgb = _dilate_edge_rgb(out_rgb, alpha, iterations=2)

        out = np.dstack([
            np.clip(out_rgb, 0, 255).astype(np.uint8),
            np.clip(alpha, 0, 255).astype(np.uint8),
        ])
        return out, {
            "mode": f"{bg_kind}+isnet" if neural_alpha is not None else bg_kind,
            "bg_rgb": [round(float(c), 1) for c in bg_rgb],
            "removed_ratio": round(float(np.mean(alpha < 14.0)), 4)
        }
    elif bg_kind == "green":
        # Strict narrow neon-green band (Hue 95..142, Sat >= 0.45) to protect Kotone's mint jacket (Hue ~170).
        hue, sat, val = rgb_to_hsv_np(rgb)
        candidate = (dist <= tolerance * 1.25) | ((hue >= 95.0) & (hue <= 142.0) & (sat >= 0.45) & (val >= 0.25))
        strict_chroma = (hue >= 102.0) & (hue <= 138.0) & (sat >= 0.68) & (val >= 0.45)
    elif bg_kind == "white":
        # Pure studio white: rely strictly on tight Euclidean distance + border connectivity so white socks/jacket stay intact.
        candidate = dist <= min(tolerance, 34.0)
        strict_chroma = np.zeros((h, w), dtype=bool)
    else:
        candidate = dist <= tolerance
        strict_chroma = np.zeros((h, w), dtype=bool)

    # Border-connected regions + any unambiguous enclosed pure-chroma holes
    labeled, _ = ndimage.label(candidate)
    border_labels = set(np.unique(np.concatenate([
        labeled[0, :], labeled[-1, :], labeled[:, 0], labeled[:, -1]
    ])))
    if np.any(strict_chroma):
        border_labels.update(np.unique(labeled[strict_chroma]))
    border_labels.discard(0)
    if not border_labels:
        return rgba.copy(), {"mode": bg_kind, "bg_rgb": [round(float(c), 1) for c in bg_rgb], "removed_ratio": 0.0}

    bg_mask = np.isin(labeled, list(border_labels))

    # Build smooth anti-aliased alpha along a 2px transition band around bg_mask.
    near_bg = ndimage.binary_dilation(bg_mask, iterations=2) & (~bg_mask)
    alpha = np.where(bg_mask, 0.0, 255.0).astype(np.float32)

    # Soft transition for boundary fringe pixels based on distance from backdrop color
    soft_lo = tolerance * 0.75
    soft_hi = tolerance * 2.15
    if bg_kind == "white":
        soft_lo = 18.0
        soft_hi = 64.0
    ramp = np.clip((dist - soft_lo) / max(1.0, soft_hi - soft_lo), 0.0, 1.0) * 255.0
    alpha = np.where(near_bg, np.minimum(alpha, ramp), alpha)

    # Slight 1-pass gentle smoothing on the boundary band only (keeps interior 100% sharp)
    blurred_alpha = ndimage.gaussian_filter(alpha, sigma=0.6)
    alpha = np.where(near_bg, blurred_alpha, alpha)

    # Color despill on semi-transparent fringe pixels so no magenta/green halo shows on dark desktops
    out_rgb = rgb.copy()
    fringe = (alpha > 0) & ndimage.binary_dilation(bg_mask, iterations=3)
    if np.any(fringe):
        if bg_kind == "magenta":
            # Pull excess R & B down toward G on fringe pixels where magenta bled in
            g_ch = out_rgb[..., 1]
            r_ch = out_rgb[..., 0]
            b_ch = out_rgb[..., 2]
            avg_rb = 0.5 * (r_ch + b_ch)
            spill = np.maximum(0.0, avg_rb - g_ch)
            out_rgb[..., 0] = np.where(fringe, np.clip(r_ch - spill * 0.85, 0, 255), r_ch)
            out_rgb[..., 2] = np.where(fringe, np.clip(b_ch - spill * 0.85, 0, 255), b_ch)
        elif bg_kind == "green":
            rb_max = np.maximum(out_rgb[..., 0], out_rgb[..., 2])
            out_rgb[..., 1] = np.where(fringe, np.minimum(out_rgb[..., 1], rb_max), out_rgb[..., 1])
        else:
            # Un-premultiply matte color gently
            a_norm = np.clip(alpha / 255.0, 0.15, 1.0)
            for c in range(3):
                unmatted = (out_rgb[..., c] - (1.0 - a_norm) * bg_rgb[c]) / a_norm
                out_rgb[..., c] = np.where(fringe, np.clip(unmatted, 0, 255), out_rgb[..., c])

    out = np.dstack([
        np.clip(out_rgb, 0, 255).astype(np.uint8),
        np.clip(alpha, 0, 255).astype(np.uint8),
    ])
    return out, {
        "mode": bg_kind,
        "bg_rgb": [round(float(c), 1) for c in bg_rgb],
        "removed_ratio": round(float(np.mean(bg_mask)), 4)
    }


def normalize_canvas(
    rgba: np.ndarray,
    canvas_size: int = 512,
    target_height_ratio: float = 0.82,
    groundline_ratio: float = 0.92,
) -> tuple[Image.Image, dict]:
    """
    Crops tightly around opaque pixels, scales consistently to `target_height_ratio`,
    centers horizontally, and aligns feet to `groundline_ratio` of the output square canvas.
    """
    alpha = rgba[..., 3]
    ys, xs = np.where(alpha >= 18)
    if len(xs) == 0 or len(ys) == 0:
        return Image.fromarray(rgba, mode="RGBA").resize((canvas_size, canvas_size), Image.Resampling.LANCZOS), {
            "empty": True
        }

    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    cropped = Image.fromarray(rgba[y0:y1, x0:x1], mode="RGBA")
    cw, ch = cropped.size

    max_h = int(round(canvas_size * target_height_ratio))
    max_w = int(round(canvas_size * 0.88))
    scale = min(max_h / max(1, ch), max_w / max(1, cw))
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))

    resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
    canvas = Image.new("RGBA", (canvas_size, canvas_size), (0, 0, 0, 0))
    paste_x = (canvas_size - nw) // 2
    ground_y = int(round(canvas_size * groundline_ratio))
    paste_y = max(4, min(canvas_size - nh, ground_y - nh))
    canvas.paste(resized, (paste_x, paste_y), resized)

    return canvas, {
        "empty": False,
        "crop_box": [x0, y0, x1, y1],
        "scaled_size": [nw, nh],
        "paste_xy": [paste_x, paste_y]
    }


def process_file(
    src_path: Path,
    dst_path: Path,
    canvas_size: int = 512,
    tolerance: float = 42.0,
    target_height_ratio: float = 0.82,
    groundline_ratio: float = 0.92,
) -> dict:
    img = Image.open(src_path).convert("RGBA")
    rgba = np.array(img)
    keyed, key_meta = remove_backdrop(rgba, tolerance=tolerance)
    normalized, norm_meta = normalize_canvas(
        keyed,
        canvas_size=canvas_size,
        target_height_ratio=target_height_ratio,
        groundline_ratio=groundline_ratio,
    )
    dst_path.parent.mkdir(parents=True, exist_ok=True)
    normalized.save(dst_path, format="PNG", optimize=True)
    return {
        "source": str(src_path.name),
        "output": str(dst_path.name),
        "keying": key_meta,
        "normalize": norm_meta,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Remove backdrop & normalize Kotone Chibigurumi PNG assets.")
    parser.add_argument("--input", "-i", type=Path, required=True, help="Input file or directory containing raw PNG/WebP images")
    parser.add_argument("--output", "-o", type=Path, required=True, help="Output directory (e.g. skins/casual/assets)")
    parser.add_argument("--size", type=int, default=512, help="Output square canvas size in px (default: 512)")
    parser.add_argument("--tolerance", type=float, default=42.0, help="Backdrop color distance tolerance (default: 42)")
    parser.add_argument("--height-ratio", type=float, default=0.82, help="Character height ratio inside canvas (default: 0.82)")
    parser.add_argument("--groundline", type=float, default=0.92, help="Feet groundline Y ratio (default: 0.92)")
    args = parser.parse_args()

    exts = {".png", ".webp", ".jpg", ".jpeg"}
    if args.input.is_file():
        files = [args.input]
    else:
        files = sorted(p for p in args.input.iterdir() if p.is_file() and p.suffix.lower() in exts)

    if not files:
        print(f"No images found in {args.input}")
        return

    report = []
    for src in files:
        dst = args.output / f"{src.stem}.png"
        info = process_file(
            src,
            dst,
            canvas_size=args.size,
            tolerance=args.tolerance,
            target_height_ratio=args.height_ratio,
            groundline_ratio=args.groundline,
        )
        report.append(info)
        print(f"[OK] {src.name} -> {dst.name} ({info['keying']['mode']}, removed={info['keying'].get('removed_ratio', 'alpha')})")

    report_path = args.output / "_pipeline_report.json"
    report_path.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Processed {len(report)} image(s). Report saved to {report_path}")


if __name__ == "__main__":
    main()
