"""
Zero-key TTS synthesis CLI helper for ktn_nuinui_vpet.
Primary engine: Edge-TTS (online neural voices).
Automatic offline fallback on Windows: Windows SAPI (System.Speech) -> WAV -> MP3 (via ffmpeg)
so TTS never breaks if Edge endpoint returns 403 or the machine is offline.
"""

from __future__ import annotations

import argparse
import asyncio
import shutil
import subprocess
import sys
from pathlib import Path


async def synth_edge(text: str, voice: str, output: Path, rate: str = "+0%") -> None:
    import edge_tts
    tmp = output.with_suffix(".tmp.mp3")
    communicate = edge_tts.Communicate(text=text, voice=voice, rate=rate)
    await communicate.save(str(tmp))
    tmp.replace(output)


def synth_windows_sapi(text: str, output: Path) -> None:
    """Offline Windows SAPI speech fallback -> WAV -> MP3."""
    wav_tmp = output.with_suffix(".sapi.wav")
    escaped = text.replace("'", "''")
    ps_script = (
        "Add-Type -AssemblyName System.Speech; "
        "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; "
        "$s.Rate = 1; "
        f"$s.SetOutputToWaveFile('{str(wav_tmp)}'); "
        f"$s.Speak('{escaped}'); "
        "$s.Dispose()"
    )
    subprocess.run(
        ["powershell", "-NoProfile", "-Command", ps_script],
        check=True,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
    )
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg and output.suffix.lower() == ".mp3":
        mp3_tmp = output.with_suffix(".tmp.mp3")
        subprocess.run(
            [ffmpeg, "-y", "-hide_banner", "-loglevel", "error", "-i", str(wav_tmp), "-q:a", "4", str(mp3_tmp)],
            check=True,
        )
        wav_tmp.unlink(missing_ok=True)
        mp3_tmp.replace(output)
    else:
        wav_tmp.replace(output)


def main() -> None:
    parser = argparse.ArgumentParser(description="Synthesize speech via Edge-TTS (with offline Windows SAPI fallback).")
    parser.add_argument("--text", required=True)
    parser.add_argument("--voice", default="zh-CN-XiaoyiNeural")
    parser.add_argument("--rate", default="+0%")
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()

    text = args.text.strip()
    if not text:
        sys.exit(1)

    args.output.parent.mkdir(parents=True, exist_ok=True)
    try:
        asyncio.run(synth_edge(text, args.voice, args.output, args.rate))
    except Exception as edge_err:
        if sys.platform == "win32":
            synth_windows_sapi(text, args.output)
        else:
            print(f"TTS failed: {edge_err}", file=sys.stderr)
            sys.exit(1)


if __name__ == "__main__":
    main()
