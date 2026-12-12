"""Surgical re-keyer for glowing-prop magenta-backdrop clips (`wave_glowstick` & `idol_wink_kiss`).

Eliminates two specific magenta-backdrop matting artifacts while preserving 100% of Wave 1
seamless-transition guarantees (BT.709 color tags, dense keyframes, alpha<=3 cleanup,
idle[0] start/end progressive convergence, and CIE Lab palette calibration):

1. `wave_glowstick`:
   The warm-yellow penlight bloom blends with magenta (#D010D9) into salmon-orange pixels
   (R > G > B, hue 10..35 deg) that the generic `solid_non_pink` shield froze at alpha=255.
   We flood-fill from transparent exterior inside the penlight halo zone—strictly stopped
   by Kotone's dark ink outlines and the crisp yellow tube boundary—then apply smooth SDF
   anti-aliasing and golden-yellow rim despill.

2. `idol_wink_kiss`:
   The floating pink heart on a magenta backdrop suffered swiss-cheese interior holes on early
   frames, ragged magenta-contaminated outer halo, and broken wispy trail crumbs.
   We isolate the glossy heart via its crisp specular white-pink rim, run binary_fill_holes(),
   smooth the silhouette morphologically, render true SDF subpixel anti-aliased alpha with
   white-pink rim color cleanup, and drop detached broken trail crumbs (Canvas beats provide
   crisp procedural sparkles/hearts at runtime).
"""

from __future__ import annotations

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import subprocess
import sys
from pathlib import Path

import numpy as np
from PIL import Image
from scipy import ndimage

SCRIPT_DIR = Path(__file__).resolve().parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

from process_assets import IsnetAnimeGuard, _dilate_edge_rgb, remove_backdrop, rgb_to_hsv_np, sample_border_color
from video_pipeline import (
    CANONICAL_PALETTE_LAB,
    _crossfade_rgba,
    calibrate_clip_palette,
    decode_frames,
    encode_preview_gif,
    normalize_frame,
)


def _disk_struct(radius: int) -> np.ndarray:
    y, x = np.ogrid[-radius : radius + 1, -radius : radius + 1]
    return (x * x + y * y) <= (radius * radius + 0.25)


def _read_webm_frame(webm_path: Path, frame_idx: int = 0) -> np.ndarray:
    cmd = [
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-c:v", "libvpx-vp9",
        "-i", str(webm_path),
        "-vf", f"select=eq(n\\,{frame_idx})",
        "-vframes", "1",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-",
    ]
    raw = subprocess.check_output(cmd)
    return np.frombuffer(raw, dtype=np.uint8).reshape(540, 960, 4).copy()


def _dilate_rgb_from_mask(rgb: np.ndarray, valid_mask: np.ndarray, target_mask: np.ndarray, iterations: int = 4) -> np.ndarray:
    out = rgb.copy()
    cur = valid_mask.copy()
    for _ in range(iterations):
        ring = ndimage.binary_dilation(cur, iterations=1) & (~cur) & target_mask
        if not np.any(ring):
            break
        acc = np.zeros_like(out)
        cnt = np.zeros(valid_mask.shape, dtype=np.float32)
        for dy, dx in ((-1, 0), (1, 0), (0, -1), (0, 1)):
            sv = np.roll(cur, shift=(dy, dx), axis=(0, 1))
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
                acc[m] += np.roll(out, shift=(dy, dx), axis=(0, 1))[m]
                cnt[m] += 1.0
        upd = ring & (cnt > 0)
        if np.any(upd):
            out[upd] = acc[upd] / cnt[upd, None]
            cur |= upd
    return out


def refine_glowstick_frame(raw_rgba: np.ndarray, keyed_rgba: np.ndarray, neural_alpha: np.ndarray | None = None) -> np.ndarray:
    """Strips magenta-contaminated salmon-orange outer glow around the yellow penlights
    and renders razor-smooth SDF-antialiased penlight edges with a crisp golden-amber anime rim."""
    out = keyed_rgba.copy()
    rgb = raw_rgba[..., :3].astype(np.float32)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    luma = 0.299 * r + 0.587 * g + 0.114 * b
    mag_ex = np.maximum(0.0, np.minimum(r, b) - g)

    # 1. Bulletproof neon-yellow penlight core detection:
    #    Penlight core is RGB~(250,250,170) (|R-G|<=20, G>=228, G-B>=62).
    #    Kotone's blonde hair maxes around (247,211,160) (R-G~36, G~211) -> 100% zero overlap with hair/ahoge!
    core_cand = (r >= 234.0) & (g >= 228.0) & (np.abs(r - g) <= 20.0) & ((g - b) >= 62.0) & (b <= 185.0)
    lbl, n_c = ndimage.label(core_cand)
    if n_c == 0:
        return out
    sizes = np.bincount(lbl.ravel())
    sizes[0] = 0
    keep_ids = []
    for cid in range(1, n_c + 1):
        if sizes[cid] < 90:
            continue
        cm = (lbl == cid)
        if float(np.percentile(g[cm], 90)) >= 238.0:
            keep_ids.append(cid)
    if not keep_ids:
        return out
    tube_core = np.isin(lbl, keep_ids)

    # 2. Expand into full crisp yellow/gold tube body (includes golden edge rim where G>=190, R-G<=34, G-B>=58)
    tube_body_cand = (r >= 200.0) & (g >= 190.0) & ((r - g) <= 34.0) & ((g - b) >= 58.0) & (b <= 188.0)
    tube_body = ndimage.binary_propagation(tube_core, mask=tube_body_cand)
    tube_body = ndimage.binary_fill_holes(tube_body)

    # 3. Identify dark brown/charcoal anime ink (protects Kotone's hair, face, hands, jacket, and penlight handle/cap)
    dark_ink = (luma < 156.0) & (mag_ex < 34.0) & (~((r > 190.0) & (g < 145.0) & (b > 110.0)))
    # Restrict bloom cleanup strictly to the penlight halo neighborhood
    glow_zone = ndimage.binary_dilation(tube_body, iterations=12)

    # Yellow (250,248,120) + Magenta (208,16,217) always drops G sharply while raising R-G and B.
    salmon_bloom = (
        glow_zone
        & (~tube_body)
        & (~dark_ink)
        & (
            ((r - g) >= 34.0)
            | (g < 192.0)
            | (b > g - 28.0)
        )
        & (~((g > r + 10.0) & (b > r + 4.0)))
    )

    ext_bg = out[..., 3] < 20
    # Strict Kotone character body shield (protects hair/face/hands/ahoge even when stick swings right beside hair)
    non_tube_body = np.zeros(tube_body.shape, dtype=bool)
    if neural_alpha is not None:
        non_tube_body = (neural_alpha >= 175.0) & (~ndimage.binary_dilation(tube_body, iterations=4))
    # Handle & grip dark pixels
    handle_dark = (luma < 145.0) & (r < 180.0) & (mag_ex < 30.0)
    handle_or_body = ndimage.binary_dilation(non_tube_body | handle_dark, iterations=2)
    barrier = tube_body | dark_ink | non_tube_body | handle_dark

    flood_mask = ext_bg | (salmon_bloom & (~barrier))
    fl_lbl, _ = ndimage.label(flood_mask)
    bg_seeds = set(np.unique(fl_lbl[ext_bg]))
    bg_seeds.discard(0)
    peeled_bg = np.isin(fl_lbl, list(bg_seeds)) if bg_seeds else ext_bg
    cut_bloom = peeled_bg & (~ext_bg)

    if not np.any(cut_bloom):
        return out

    alpha = out[..., 3].astype(np.float32)
    out_rgb = out[..., :3].astype(np.float32)
    alpha[cut_bloom] = 0.0

    # 4. Build silky-smooth SDF capsule contour for the penlight tubes (eliminates diagonal stair-step waviness!)
    #    Include the crisp dark-brown cap/edge directly touching tube_body
    tube_cap_ink = dark_ink & ndimage.binary_dilation(tube_body, iterations=3) & (~handle_or_body)
    tube_raw_shape = ndimage.binary_fill_holes(tube_body | tube_cap_ink)
    tube_raw_shape = ndimage.binary_closing(tube_raw_shape, structure=_disk_struct(2))
    tube_raw_shape = ndimage.binary_opening(tube_raw_shape, structure=_disk_struct(1))
    # Gaussian level-set smooths diagonal edges into crisp straight anime penlight contours!
    smooth_lvl = ndimage.gaussian_filter(tube_raw_shape.astype(np.float32), sigma=1.55)
    smooth_tube = (smooth_lvl >= 0.45) | tube_core
    smooth_tube = ndimage.binary_fill_holes(smooth_tube)

    # Clear any remaining ragged teeth within 4px outside smooth_tube (strictly outside handle/body)
    near_tube_outside = ndimage.binary_dilation(smooth_tube, iterations=4) & (~smooth_tube) & (~handle_or_body) & (~dark_ink)
    alpha[near_tube_outside] = 0.0

    # True SDF subpixel anti-aliased alpha along the smooth penlight silhouette
    dist_in = ndimage.distance_transform_edt(smooth_tube)
    dist_out = ndimage.distance_transform_edt(~smooth_tube)
    sdf = dist_in - dist_out
    tube_sdf_zone = (sdf >= -1.2) & (sdf <= 3.2) & (~handle_or_body)
    tube_aa_alpha = np.clip((sdf + 0.55) / 1.65, 0.0, 1.0) * 255.0
    tube_aa_alpha = np.where(tube_aa_alpha < 14.0, 0.0, tube_aa_alpha)
    alpha = np.where(tube_sdf_zone, tube_aa_alpha, alpha)
    # Keep interior of smooth_tube opaque
    alpha = np.where(smooth_tube & (sdf > 1.5), 255.0, alpha)

    # 5. Clean RGB on tube rim: replace any salmon/magenta contamination + apply crisp 1.8px warm golden-amber
    #    anime outline matching Kotone's lineart weight so penlights pop cleanly on BOTH dark & white desktops!
    tube_active = (alpha > 0.0) & (sdf >= -1.2) & (~handle_or_body)
    # Repair any salmon/magenta pixels inside tube_active from clean bright yellow core
    clean_yellow_src = tube_body & (sdf >= 1.6) & ((out_rgb[..., 0] - out_rgb[..., 1]) <= 24.0) & ((out_rgb[..., 1] - out_rgb[..., 2]) >= 58.0)
    dirty_tube = tube_active & (~dark_ink) & (((out_rgb[..., 0] - out_rgb[..., 1]) > 24.0) | (out_rgb[..., 2] > out_rgb[..., 1] - 45.0) | (out_rgb[..., 1] < 185.0))
    if np.any(dirty_tube) and np.any(clean_yellow_src):
        repaired_y = _dilate_rgb_from_mask(out_rgb, clean_yellow_src, dirty_tube, iterations=6)
        out_rgb = np.where(dirty_tube[..., None], repaired_y, out_rgb)

    # Subtle crisp warm amber-gold anime rim right at the outer 1.8px edge (0..2.2px from boundary, skipping dark cap ink)
    rim_band = tube_active & (sdf <= 2.4) & (~tube_cap_ink)
    if np.any(rim_band):
        # Smooth bell-shaped rim blend: strongest at outer 0..1.4px, fading cleanly into bright yellow core by 2.4px
        rim_w = np.clip(1.0 - np.maximum(0.0, sdf - 0.8) / 1.6, 0.0, 1.0) * 0.72
        amber_rim = np.array([228.0, 158.0, 46.0], dtype=np.float32)
        blended = out_rgb * (1.0 - rim_w[..., None]) + amber_rim * rim_w[..., None]
        out_rgb = np.where(rim_band[..., None], blended, out_rgb)

    out[..., :3] = np.clip(np.round(out_rgb), 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(np.round(alpha), 0, 255).astype(np.uint8)
    return out


def refine_wink_kiss_frame(raw_rgba: np.ndarray, keyed_rgba: np.ndarray, neural_alpha: np.ndarray | None = None) -> np.ndarray:
    """Rebuilds a razor-clean glossy pink heart with zero holes/fringe and removes broken trail crumbs."""
    out = keyed_rgba.copy()
    h, w, _ = out.shape
    rgb = raw_rgba[..., :3].astype(np.float32)
    bg_rgb = sample_border_color(rgb)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    dist_bg = np.linalg.norm(rgb - bg_rgb.reshape(1, 1, 3), axis=2)

    alpha = out[..., 3].astype(np.float32)
    out_rgb = out[..., :3].astype(np.float32)

    # 1. Identify Kotone's body (strictly protected; never touch her face, hair, hands, clothes)
    fg_lbl, n_fg = ndimage.label(alpha >= 14.0)
    if n_fg == 0:
        return out
    fg_sizes = np.bincount(fg_lbl.ravel())
    fg_sizes[0] = 0
    main_id = int(np.argmax(fg_sizes))

    # Build strict character-body mask using IS-Net Anime (never includes the floating heart or trail!)
    if neural_alpha is not None:
        # Main connected component of IS-Net >= 80 is strictly Kotone's character body
        n_lbl, n_num = ndimage.label(neural_alpha >= 80.0)
        if n_num > 0:
            n_sizes = np.bincount(n_lbl.ravel())
            n_sizes[0] = 0
            n_main = int(np.argmax(n_sizes))
            kotone_body = (n_lbl == n_main)
        else:
            kotone_body = (fg_lbl == main_id)
    else:
        kotone_body = (fg_lbl == main_id)

    kotone_body_safe = ndimage.binary_dilation(kotone_body, iterations=3)

    # 2. Detect the glossy floating pink heart from RAW RGB (strictly outside Kotone's core body,
    #    allowing overlap only in the 1-3px contact zone when heart leaves fingertips at t~2.2s).
    #    Heart specular white-pink rim has R>=228, G>=148, B>=182; interior pink has R>=232, G>=125, B>=190.
    #    Using the crisp specular rim + bright core and filling interior holes avoids outer magenta bloom!
    heart_outer_region = ~ndimage.binary_erosion(kotone_body, iterations=1)
    # Crisp bright white-pink rim & glossy pink core (excludes magenta outer bloom where G <= 138 or R <= 225)
    heart_seed = (
        heart_outer_region
        & (r >= 228.0)
        & (g >= 148.0)
        & (b >= 182.0)
        & (dist_bg >= 134.0)
        & (~kotone_body)
    )
    # Also bridge into solid glossy pink heart center (R>=232, G>=128, B>=195) ONLY inside filled bright contour
    heart_filled_cand = ndimage.binary_fill_holes(heart_seed)
    # Include solid pink core directly enclosed or adjacent inside bright rim (handles early t=2.3-2.5s heart)
    heart_core_extra = (
        heart_outer_region
        & (~kotone_body)
        & (r >= 234.0)
        & (g >= 134.0)
        & (b >= 196.0)
        & (dist_bg >= 122.0)
    )
    heart_union = ndimage.binary_fill_holes(heart_filled_cand | heart_core_extra)
    # Morphological open (radius=4) cleanly snips off the trail root stub attached to the left lobe of the heart!
    heart_clean_cand = ndimage.binary_opening(heart_union, structure=_disk_struct(4))
    heart_clean_cand = ndimage.binary_closing(heart_clean_cand, structure=_disk_struct(3))
    heart_clean_cand = ndimage.binary_fill_holes(heart_clean_cand)

    h_lbl, h_num = ndimage.label(heart_clean_cand)
    clean_heart = np.zeros((h, w), dtype=bool)
    if h_num > 0:
        h_sizes = np.bincount(h_lbl.ravel())
        h_sizes[0] = 0
        h_slices = ndimage.find_objects(h_lbl)
        best_cid = 0
        best_sz = 0
        for cid in range(1, h_num + 1):
            sz = int(h_sizes[cid])
            if sz < 120:
                continue
            sl = h_slices[cid - 1]
            cm = (h_lbl[sl] == cid)
            bh = sl[0].stop - sl[0].start
            bw = sl[1].stop - sl[1].start
            aspect = bw / max(1.0, float(bh))
            mean_r = float(np.mean(r[sl][cm]))
            mean_g = float(np.mean(g[sl][cm]))
            # Genuine glossy heart: compact shape, bright pink/white (mean_r >= 235, mean_g >= 145)
            if 0.55 <= aspect <= 1.85 and mean_r >= 234.0 and mean_g >= 142.0:
                if sz > best_sz:
                    best_sz = sz
                    best_cid = cid
        if best_cid > 0:
            clean_heart = (h_lbl == best_cid)
            # Smooth final contour cleanly via Gaussian level-set (eliminates any pixel stair-stepping & trail nub!)
            smooth_lvl = ndimage.gaussian_filter(clean_heart.astype(np.float32), sigma=1.6)
            clean_heart = smooth_lvl >= 0.48
            clean_heart = ndimage.binary_fill_holes(clean_heart)

    # 3. Clear ALL non-body clutter (ragged trail, stray white dust crumbs, old jagged heart halo)
    non_body = ~kotone_body_safe
    alpha = np.where(non_body, 0.0, alpha)

    # Also clear any ragged pink heart halo / trail stub glued right outside kotone_body_safe edge
    if np.any(clean_heart):
        # Compute smooth subpixel SDF alpha for the glossy heart (1.7px smooth anti-aliased edge)
        dist_in = ndimage.distance_transform_edt(clean_heart)
        dist_out = ndimage.distance_transform_edt(~clean_heart)
        sdf = dist_in - dist_out  # >0 inside, <=0 outside
        heart_alpha = np.clip((sdf + 0.55) / 1.75, 0.0, 1.0) * 255.0
        heart_alpha = np.where(heart_alpha < 14.0, 0.0, heart_alpha)

        # Clean heart RGB: keep raw glossy pink interior & specular highlights,
        # and repair the outer 2.5px rim so ZERO magenta backdrop contamination remains!
        heart_active = heart_alpha > 0.0
        heart_rgb = rgb.copy()
        # Any pixel on the outer 2.5px of the heart that has magenta drop in G or lower R than the crisp white-pink rim
        rim_dirty = heart_active & (sdf <= 2.6) & ((g < 168.0) | (r < 238.0))
        if np.any(rim_dirty):
            # Dilate clean bright glossy rim/interior pixels outward into rim_dirty
            clean_rim_src = clean_heart & (sdf >= 1.2) & (r >= 238.0) & (g >= 155.0)
            if np.any(clean_rim_src):
                repaired_h = _dilate_rgb_from_mask(heart_rgb, clean_rim_src, rim_dirty, iterations=5)
                # Gently lift outer 1.5px AA pixels toward crisp glossy pale-pink-white so dark bg never shows dull purple
                outer_aa = rim_dirty & (sdf <= 1.5)
                target_white_pink = np.array([255.0, 226.0, 244.0], dtype=np.float32)
                repaired_h = np.where(
                    outer_aa[..., None],
                    repaired_h * 0.65 + target_white_pink * 0.35,
                    repaired_h,
                )
                heart_rgb = np.where(rim_dirty[..., None], repaired_h, heart_rgb)

        # Composite clean heart cleanly without overwriting Kotone's opaque hand/body
        write_heart = heart_active & (~kotone_body)
        out_rgb = np.where(write_heart[..., None], heart_rgb, out_rgb)
        alpha = np.where(write_heart, np.maximum(alpha, heart_alpha), alpha)

    # Also remove any tiny residual detached pink crumbs right on the 1-3px outer halo of kotone_body_safe
    fg2, n2 = ndimage.label(alpha >= 14.0)
    if n2 > 1:
        sz2 = np.bincount(fg2.ravel())
        sz2[0] = 0
        m2 = int(np.argmax(sz2))
        for cid in range(1, n2 + 1):
            if cid == m2:
                continue
            comp = (fg2 == cid)
            if np.any(clean_heart & comp):
                continue
            # Drop all other detached specks/trail crumbs
            alpha[comp] = 0.0

    out[..., :3] = np.clip(np.round(out_rgb), 0, 255).astype(np.uint8)
    out[..., 3] = np.clip(np.round(alpha), 0, 255).astype(np.uint8)
    return out


def encode_vp9_alpha_bt709(
    frames: list[np.ndarray],
    fps: float,
    out_webm: Path,
    *,
    crf: int = 24,
    keyint: int = 12,
) -> None:
    h, w, _ = frames[0].shape
    out_webm.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
        "-f", "rawvideo",
        "-pix_fmt", "rgba",
        "-s", f"{w}x{h}",
        "-r", f"{fps:.3f}",
        "-i", "-",
        "-c:v", "libvpx-vp9",
        "-pix_fmt", "yuva420p",
        "-colorspace", "bt709",
        "-color_primaries", "bt709",
        "-color_trc", "bt709",
        "-auto-alt-ref", "0",
        "-b:v", "0",
        "-crf", str(crf),
        "-g", str(keyint),
        "-keyint_min", str(keyint),
        "-an",
        str(out_webm),
    ]
    proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    assert proc.stdin is not None
    for f in frames:
        proc.stdin.write(f.tobytes())
    proc.stdin.close()
    rc = proc.wait()
    if rc != 0:
        raise RuntimeError(f"ffmpeg VP9-alpha bt709 encoding failed with code {rc}")


def apply_wave1_seam_and_clean(norm_frames: list[np.ndarray], idle0: np.ndarray) -> list[np.ndarray]:
    """Applies Wave 1 alpha<=3 zeroing, 2px edge RGB bleed, and idle[0] start/end convergence."""
    out = [f.copy() for f in norm_frames]
    # Progressive start/end convergence to idle[0] (identical to Wave 1 standing loops -> IoU >= 0.999)
    start_weights = (1.0, 0.72, 0.42, 0.18)
    for i, w_idle in enumerate(start_weights):
        if i < len(out):
            out[i] = _crossfade_rgba(out[i], idle0, w_idle)
    end_weights = (0.18, 0.42, 0.72, 1.0)
    for k, w_idle in enumerate(end_weights):
        idx = len(out) - len(end_weights) + k
        if 0 <= idx < len(out):
            out[idx] = _crossfade_rgba(out[idx], idle0, w_idle)

    # Clean alpha <= 3 -> 0 and dilate foreground RGB 2px for clean yuva420p subsampling
    for i, f in enumerate(out):
        a = f[..., 3]
        a_clean = np.where(a <= 3, 0, a).astype(np.uint8)
        rgb_pad = _dilate_edge_rgb(f[..., :3].astype(np.float32), a_clean.astype(np.float32), iterations=2)
        f[..., :3] = np.clip(np.round(rgb_pad), 0, 255).astype(np.uint8)
        f[..., 3] = a_clean
        out[i] = f
    return out


def rekey_clip(
    clip_name: str,
    raw_mp4: Path,
    out_webm: Path,
    idle_webm: Path,
    neural_guard: IsnetAnimeGuard | None,
    *,
    preview_dir: Path | None = None,
    write_webm: bool = True,
) -> dict:
    raw_frames = decode_frames(raw_mp4, fps=24.0)
    print(f"[{clip_name}] Decoded {len(raw_frames)} frames from {raw_mp4.name}", flush=True)

    sample_indices = [36, 60, 84, 108] if clip_name == "wave_glowstick" else [56, 72, 82, 92]
    if not write_webm:
        # Fast preview mode: only key & compare sample frames (runs in ~2s!)
        sub_raw = [raw_frames[i] for i in sample_indices]
        sub_na = [neural_guard.predict_alpha(f[..., :3]) if neural_guard else None for f in sub_raw]
        keyed_sub = []
        for raw_f, n_a in zip(sub_raw, sub_na):
            base_rgba, _ = remove_backdrop(raw_f, tolerance=42.0, neural_alpha=n_a)
            if clip_name == "wave_glowstick":
                refined = refine_glowstick_frame(raw_f, base_rgba, n_a)
            elif clip_name == "idol_wink_kiss":
                refined = refine_wink_kiss_frame(raw_f, base_rgba, n_a)
            else:
                refined = base_rgba
            keyed_sub.append(refined)
        keyed_sub = calibrate_clip_palette(keyed_sub, target_palette_lab=CANONICAL_PALETTE_LAB)
        src_h, src_w, _ = keyed_sub[0].shape
        anchor = {"center_x": src_w / 2.0, "height": src_h * 0.65, "max_y": src_h * 0.85}
        norm_sub = [normalize_frame(f, anchor, out_w=960, out_h=540, scale_factor=1.0) for f in keyed_sub]
        for f in norm_sub:
            a_clean = np.where(f[..., 3] <= 3, 0, f[..., 3]).astype(np.uint8)
            rgb_pad = _dilate_edge_rgb(f[..., :3].astype(np.float32), a_clean.astype(np.float32), iterations=2)
            f[..., :3] = np.clip(np.round(rgb_pad), 0, 255).astype(np.uint8)
            f[..., 3] = a_clean
        if preview_dir is not None:
            preview_dir.mkdir(parents=True, exist_ok=True)
            bg_dark = Image.new("RGBA", (960, 540), (24, 28, 38, 255))
            bg_light = Image.new("RGBA", (960, 540), (246, 248, 252, 255))
            rows = []
            for idx, new_f in zip(sample_indices, norm_sub):
                old_f = _read_webm_frame(out_webm, idx) if out_webm.exists() else new_f
                old_im = Image.fromarray(old_f, mode="RGBA")
                new_im = Image.fromarray(new_f, mode="RGBA")
                crop_box = (255, 115, 695, 365) if clip_name == "wave_glowstick" else (210, 80, 540, 360)
                old_d = Image.alpha_composite(bg_dark, old_im).convert("RGB").crop(crop_box)
                new_d = Image.alpha_composite(bg_dark, new_im).convert("RGB").crop(crop_box)
                old_l = Image.alpha_composite(bg_light, old_im).convert("RGB").crop(crop_box)
                new_l = Image.alpha_composite(bg_light, new_im).convert("RGB").crop(crop_box)
                cw, ch = old_d.size
                scale = 2
                row = Image.new("RGB", (cw * scale * 4, ch * scale), (16, 16, 16))
                for col_i, tile in enumerate((old_d, new_d, old_l, new_l)):
                    row.paste(tile.resize((cw * scale, ch * scale), Image.Resampling.NEAREST), (col_i * cw * scale, 0))
                rows.append(row)
            sheet = Image.new("RGB", (rows[0].width, rows[0].height * len(rows)))
            for r_i, r_im in enumerate(rows):
                sheet.paste(r_im, (0, r_i * rows[0].height))
            sheet_path = preview_dir / f"{clip_name}_before_after.png"
            sheet.save(sheet_path)
            print(f"[{clip_name}] Saved preview comparison sheet: {sheet_path}", flush=True)
        return {"clip": clip_name, "preview_frames": sample_indices}

    neural_alphas = [neural_guard.predict_alpha(f[..., :3]) if neural_guard else None for f in raw_frames]
    print(f"[{clip_name}] IS-Net done, running multi-threaded re-key...", flush=True)

    cpu_threads = max(2, min(8, os.cpu_count() or 6))

    def _process_one(pair: tuple[np.ndarray, np.ndarray | None]) -> np.ndarray:
        raw_f, n_a = pair
        base_rgba, _ = remove_backdrop(raw_f, tolerance=42.0, neural_alpha=n_a)
        if clip_name == "wave_glowstick":
            return refine_glowstick_frame(raw_f, base_rgba, n_a)
        if clip_name == "idol_wink_kiss":
            return refine_wink_kiss_frame(raw_f, base_rgba, n_a)
        return base_rgba

    with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
        keyed_frames = list(tex.map(_process_one, zip(raw_frames, neural_alphas)))

    # Match exact canonical CIE Lab palette across Kotone's hair/skin/mint jacket
    keyed_frames = calibrate_clip_palette(keyed_frames, target_palette_lab=CANONICAL_PALETTE_LAB)

    src_h, src_w, _ = keyed_frames[0].shape
    anchor = {
        "center_x": src_w / 2.0,
        "height": src_h * 0.65,
        "max_y": src_h * 0.85,
    }
    with ThreadPoolExecutor(max_workers=cpu_threads) as tex:
        norm_frames = list(tex.map(lambda f: normalize_frame(f, anchor, out_w=960, out_h=540, scale_factor=1.0), keyed_frames))

    idle0 = _read_webm_frame(idle_webm, 0)
    norm_frames = apply_wave1_seam_and_clean(norm_frames, idle0)

    # Save before/after comparison sheets if preview_dir requested
    if preview_dir is not None:
        preview_dir.mkdir(parents=True, exist_ok=True)
        sample_indices = [36, 60, 84, 108] if clip_name == "wave_glowstick" else [56, 72, 82, 92]
        bg_dark = Image.new("RGBA", (960, 540), (24, 28, 38, 255))
        bg_light = Image.new("RGBA", (960, 540), (246, 248, 252, 255))

        rows = []
        for idx in sample_indices:
            old_f = _read_webm_frame(out_webm, idx) if out_webm.exists() else norm_frames[idx]
            new_f = norm_frames[idx]
            old_im = Image.fromarray(old_f, mode="RGBA")
            new_im = Image.fromarray(new_f, mode="RGBA")

            # Full-frame dark & light + 3x prop zoom crop
            crop_box = (255, 115, 695, 365) if clip_name == "wave_glowstick" else (210, 80, 540, 360)
            old_d = Image.alpha_composite(bg_dark, old_im).convert("RGB").crop(crop_box)
            new_d = Image.alpha_composite(bg_dark, new_im).convert("RGB").crop(crop_box)
            old_l = Image.alpha_composite(bg_light, old_im).convert("RGB").crop(crop_box)
            new_l = Image.alpha_composite(bg_light, new_im).convert("RGB").crop(crop_box)

            cw, ch = old_d.size
            scale = 2
            row = Image.new("RGB", (cw * scale * 4, ch * scale), (16, 16, 16))
            for col_i, tile in enumerate((old_d, new_d, old_l, new_l)):
                row.paste(tile.resize((cw * scale, ch * scale), Image.Resampling.NEAREST), (col_i * cw * scale, 0))
            rows.append(row)

        sheet = Image.new("RGB", (rows[0].width, rows[0].height * len(rows)))
        for r_i, r_im in enumerate(rows):
            sheet.paste(r_im, (0, r_i * rows[0].height))
        sheet_path = preview_dir / f"{clip_name}_before_after.png"
        sheet.save(sheet_path)
        print(f"[{clip_name}] Saved comparison sheet: {sheet_path}", flush=True)

    if write_webm:
        encode_vp9_alpha_bt709(norm_frames, fps=24.0, out_webm=out_webm, crf=24, keyint=12)
        gif_path = Path("raw/previews") / f"{clip_name}.gif"
        if gif_path.parent.exists():
            try:
                encode_preview_gif(out_webm, gif_path)
            except Exception:
                pass
        size_kb = out_webm.stat().st_size / 1024.0
        print(f"[{clip_name}] Encoded clean BT.709 WebM -> {out_webm} ({size_kb:.1f} KB)", flush=True)

    # Verify seam IoU against idle[0]
    m_idle = idle0[..., 3] > 20
    m0 = norm_frames[0][..., 3] > 20
    ml = norm_frames[-1][..., 3] > 20
    iou0 = float((m_idle & m0).sum() / max(1, (m_idle | m0).sum()))
    ioul = float((m_idle & ml).sum() / max(1, (m_idle | ml).sum()))
    return {"clip": clip_name, "frames": len(norm_frames), "iou_start": round(iou0, 5), "iou_end": round(ioul, 5)}


def main() -> None:
    ap = argparse.ArgumentParser(description="Surgical re-keyer for wave_glowstick & idol_wink_kiss.")
    ap.add_argument("--clips", nargs="+", default=["wave_glowstick", "idol_wink_kiss"])
    ap.add_argument("--preview-dir", type=Path, default=None)
    ap.add_argument("--preview-only", action="store_true")
    args = ap.parse_args()

    guard = IsnetAnimeGuard.try_load("auto")
    if guard is not None:
        print(f"[NEURAL] Loaded {guard.model_path.name} on {guard.providers}", flush=True)
    else:
        print("[NEURAL] Warning: IS-Net ONNX not found, running pure CV fallback", flush=True)

    idle_webm = Path("skins/casual/assets/idle.webm")
    summary = []
    for name in args.clips:
        raw_mp4 = Path("video_dsh_v2") / f"{name}.mp4"
        out_webm = Path("skins/casual/assets") / f"{name}.webm"
        res = rekey_clip(
            name,
            raw_mp4,
            out_webm,
            idle_webm,
            guard,
            preview_dir=args.preview_dir,
            write_webm=not args.preview_only,
        )
        summary.append(res)
    print(json.dumps(summary, indent=2))


if __name__ == "__main__":
    main()
