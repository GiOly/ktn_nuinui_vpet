"""
Generates standardized 1280x720 (16:9) chroma-backdrop anchor keyframes from our
normalized 2D chibi transparent PNGs (e.g. skins/casual/assets/idle.png, sleep_loop.png).

Follows dsh-pet's exact spatial framing rule:
  - 16:9 (1280x720) so Seedance 2.5 with `ratio: "adaptive"` outputs exact 16:9 video
  - Character head at ~20% height, feet at ~85% height, horizontally centered (50%)
  - Pure flat backdrop (#FF00FF magenta by default to protect Kotone's mint jacket, or #00FF00 green)
"""

from __future__ import annotations

import argparse
from pathlib import Path
import numpy as np
from PIL import Image

BACKDROPS = {
    "magenta": (255, 0, 255),
    "green": (0, 255, 0),
}


def build_keyframe(
    src_png: Path,
    dst_png: Path,
    *,
    width: int = 1280,
    height: int = 720,
    head_y_ratio: float = 0.20,
    feet_y_ratio: float = 0.85,
    backdrop: str = "magenta",
) -> Path:
    img = Image.open(src_png).convert("RGBA")
    rgba = np.array(img)
    ys, xs = np.where(rgba[..., 3] > 20)
    if len(xs) == 0 or len(ys) == 0:
        raise RuntimeError(f"Empty alpha in {src_png}")

    x0, x1 = int(xs.min()), int(xs.max()) + 1
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    cropped = img.crop((x0, y0, x1, y1))
    cw, ch = cropped.size

    target_h = int(round(height * (feet_y_ratio - head_y_ratio)))
    scale = target_h / max(1, ch)
    nw = max(1, int(round(cw * scale)))
    nh = max(1, int(round(ch * scale)))

    resized = cropped.resize((nw, nh), Image.Resampling.LANCZOS)
    bg_rgb = BACKDROPS.get(backdrop, BACKDROPS["magenta"])
    canvas = Image.new("RGB", (width, height), bg_rgb)

    paste_x = (width - nw) // 2
    paste_y = int(round(height * feet_y_ratio)) - nh
    canvas.paste(resized, (paste_x, paste_y), resized)

    dst_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(dst_png, format="PNG")
    return dst_png


def main() -> None:
    parser = argparse.ArgumentParser(description="Prepare 1280x720 Seedance anchor keyframes from transparent skin PNGs.")
    parser.add_argument("--assets-dir", type=Path, default=Path("skins/casual/assets"))
    parser.add_argument("--output", "-o", type=Path, default=Path("raw/seedance_keyframes"))
    parser.add_argument("--backdrop", choices=["magenta", "green"], default="magenta")
    parser.add_argument("--names", type=str, default="idle,sleep_loop")
    args = parser.parse_args()

    for name in [n.strip() for n in args.names.split(",") if n.strip()]:
        src = args.assets_dir / f"{name}.png"
        if not src.exists():
            print(f"[SKIP] missing {src}")
            continue
        # Sleep sitting pose sits lower so feet stay aligned at 85% while keeping realistic sitting scale
        head_ratio = 0.34 if name == "sleep_loop" else 0.20
        out = build_keyframe(
            src,
            args.output / f"{name}_16x9.png",
            head_y_ratio=head_ratio,
            feet_y_ratio=0.85,
            backdrop=args.backdrop,
        )
        print(f"[KEYFRAME OK] {src.name} -> {out}")


if __name__ == "__main__":
    main()
