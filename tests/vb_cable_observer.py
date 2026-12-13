"""Capture a short PCM window from one explicitly named VB-CABLE recording endpoint."""
import argparse
import json
import math
import re
import sys
import time

import numpy as np
from vb_cable_loopback import Device, PcmFormat

RATE = 48000
CHANNELS = 2
FRAME_BYTES = CHANNELS * 2
ENDPOINT = re.compile(r"^CABLE Output(?:\s|$)", re.IGNORECASE)


def record(seconds):
    capture = Device("In")
    candidates = [device for device in capture.list() if ENDPOINT.match(device[1])]
    if len(candidates) != 1:
        raise RuntimeError(f"Expected one matching VB-CABLE recording endpoint, found {candidates!r}.")
    index, name = candidates[0]
    frames = round(seconds * RATE)
    chunk_frames = RATE // 4
    pcm = PcmFormat(1, CHANNELS, RATE, RATE * FRAME_BYTES, FRAME_BYTES, 16, 0)
    try:
        capture.open(index, pcm)
        for start in range(0, frames, chunk_frames):
            capture.queue(min(chunk_frames, frames - start) * FRAME_BYTES)
        capture.check("Start", capture.handle)
        deadline = time.monotonic() + seconds + 3
        while not capture.done():
            if time.monotonic() > deadline:
                raise RuntimeError(f"Timed out capturing {seconds:g} seconds from {name}.")
            time.sleep(0.02)
        payload = capture.recorded()
        if len(payload) != frames * FRAME_BYTES:
            raise RuntimeError(f"Expected {frames} frames from {name}, got {len(payload) // FRAME_BYTES}.")
        return name, np.frombuffer(payload, dtype="<i2").reshape((-1, CHANNELS)).astype(float) / 32768
    finally:
        capture.close()


def dbfs(amplitude):
    return round(20 * math.log10(amplitude), 2) if amplitude > 0 else None


def rms_projection(samples, window, hertz):
    phase = np.arange(len(samples)) * (-2j * np.pi * hertz / RATE)
    coefficient = np.exp(phase) @ (samples * window[:, None])
    return float(np.abs(coefficient).max() * math.sqrt(2) / window.sum())


def measure(pcm, args):
    samples = pcm - pcm.mean(axis=0)
    window = np.hanning(len(samples))
    rms = float(np.sqrt(np.mean(pcm ** 2, axis=0)).max())
    peak = dbfs(float(np.abs(pcm).max()))
    strongest = np.abs(np.fft.rfft(samples * window[:, None], axis=0)).max(axis=1)
    peak_bin = int(np.argmax(strongest[1:])) + 1
    dominant = round(peak_bin * RATE / len(samples), 2) if strongest[peak_bin] > 0 else None
    selected = dbfs(rms_projection(samples, window, args.frequency))
    rejected = dbfs(rms_projection(samples, window, args.reject_frequency))
    rms_dbfs = dbfs(rms)
    quiet = rms_dbfs is None or rms_dbfs <= args.quiet_below
    rejected_quiet = rejected is None or rejected <= args.quiet_below
    tone = (selected is not None and selected >= args.tone_above and dominant is not None
            and abs(dominant - args.frequency) <= 2 and rejected_quiet)
    passed = {"tone": tone, "quiet": quiet, "report": True}[args.expect]
    return {
        "analyzed_seconds": len(samples) / RATE,
        "dominant_hz": dominant,
        "rms_dbfs": rms_dbfs,
        "peak_dbfs": peak,
        "expected_hz": args.frequency,
        "expected_rms_dbfs": selected,
        "rejected_hz": args.reject_frequency,
        "rejected_rms_dbfs": rejected,
        "expect": args.expect,
        "pass": passed,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seconds", type=float, default=2)
    parser.add_argument("--windows", type=int, choices=(1, 2), default=1)
    parser.add_argument("--frequency", type=float, default=440)
    parser.add_argument("--reject-frequency", type=float, default=930)
    parser.add_argument("--expect", choices=("tone", "quiet", "report"), default="report")
    parser.add_argument("--quiet-below", type=float, default=-65)
    parser.add_argument("--tone-above", type=float, default=-50)
    args = parser.parse_args()
    if not 0.25 + 0.5 * args.windows <= args.seconds <= 10:
        parser.error("each analysis window needs at least 0.5 seconds after startup")
    if not all(1 <= frequency < RATE / 2 for frequency in (args.frequency, args.reject_frequency)):
        parser.error("frequencies must be between 1 Hz and the Nyquist limit")

    name, pcm = record(args.seconds)
    # Omit the first capture buffer to allow endpoint startup to settle.
    pcm = pcm[RATE // 4:]
    result = {"endpoint": name, "captured_seconds": args.seconds, **measure(pcm, args)}
    if args.windows > 1:
        windows = [measure(window, args) for window in np.array_split(pcm, args.windows)]
        result["windows"] = windows
        result["pass"] = result["pass"] and all(window["pass"] for window in windows)
    print(json.dumps(result, ensure_ascii=False), flush=True)
    return 0 if result["pass"] else 1


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    try:
        raise SystemExit(main())
    except (OSError, ValueError, RuntimeError) as error:
        print(f"Capture probe error: {error}", file=sys.stderr)
        raise SystemExit(2)
