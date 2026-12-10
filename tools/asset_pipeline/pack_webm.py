"""
Optional VP9-Alpha WebM encoder for upgrading any action from PNG frames to smooth transparent video.
Requires `ffmpeg` on PATH.
"""

from __future__ import annotations

import argparse
import shutil
import subprocess
from pathlib import Path


def pack_frames_to_webm(input_dir: Path, output_path: Path, fps: int = 12, crf: int = 30) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH")

    frames = sorted(p for p in input_dir.iterdir() if p.is_file() and p.suffix.lower() == ".png")
    if not frames:
        raise RuntimeError(f"No PNG frames found in {input_dir}")

    output_path.parent.mkdir(parents=True, exist_ok=True)
    # Create temporary concat list so arbitrarily named frames work seamlessly
    list_file = output_path.parent / f".{output_path.stem}_concat.txt"
    frame_dur = 1.0 / max(1, fps)
    lines = []
    for f in frames:
        escaped = str(f.resolve()).replace("\\", "/").replace("'", "'\\''")
        lines.append(f"file '{escaped}'")
        lines.append(f"duration {frame_dur:.6f}")
    # Repeat last frame per ffmpeg concat demuxer specification
    last_escaped = str(frames[-1].resolve()).replace("\\", "/").replace("'", "'\\''")
    lines.append(f"file '{last_escaped}'")
    list_file.write_text("\n".join(lines), encoding="utf-8")

    try:
        cmd = [
            ffmpeg,
            "-y",
            "-hide_banner",
            "-loglevel", "error",
            "-f", "concat",
            "-safe", "0",
            "-i", str(list_file),
            "-c:v", "libvpx-vp9",
            "-pix_fmt", "yuva420p",
            "-auto-alt-ref", "0",
            "-b:v", "0",
            "-crf", str(crf),
            "-an",
            str(output_path),
        ]
        subprocess.run(cmd, check=True)
        print(f"[WEBM] Packed {len(frames)} frames -> {output_path}")
    finally:
        list_file.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Pack transparent PNG frames into VP9-Alpha WebM.")
    parser.add_argument("--input", "-i", type=Path, required=True, help="Directory of transparent PNG frames")
    parser.add_argument("--output", "-o", type=Path, required=True, help="Output .webm path")
    parser.add_argument("--fps", type=int, default=12, help="Frames per second (default: 12)")
    parser.add_argument("--crf", type=int, default=30, help="VP9 CRF quality (lower is sharper, default: 30)")
    args = parser.parse_args()
    pack_frames_to_webm(args.input, args.output, fps=args.fps, crf=args.crf)


if __name__ == "__main__":
    main()
