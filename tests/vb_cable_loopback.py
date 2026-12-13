"""Measure a WAV loopback through the standard VB-CABLE endpoints on Windows."""
import argparse
import ctypes as c
from ctypes import wintypes as w
from pathlib import Path
import math
import sys
import time
import wave


class InputCaps(c.Structure):
    _fields_ = [
        ("manufacturer", w.WORD), ("product", w.WORD), ("version", w.UINT),
        ("name", w.WCHAR * 32), ("formats", w.DWORD), ("channels", w.WORD),
        ("reserved", w.WORD),
    ]


class OutputCaps(c.Structure):
    _fields_ = InputCaps._fields_ + [("support", w.DWORD)]


class PcmFormat(c.Structure):
    _pack_ = 1
    _fields_ = [
        ("tag", w.WORD), ("channels", w.WORD), ("rate", w.DWORD),
        ("bytes_per_second", w.DWORD), ("block_align", w.WORD),
        ("bits", w.WORD), ("extension_size", w.WORD),
    ]


class Header(c.Structure):
    _fields_ = [
        ("data", c.c_void_p), ("capacity", w.DWORD), ("recorded", w.DWORD),
        ("user", c.c_size_t), ("flags", w.DWORD), ("loops", w.DWORD),
        ("next", c.c_void_p), ("reserved", c.c_size_t),
    ]


class Device:
    def __init__(self, direction):
        dll = c.WinDLL("winmm")
        self.direction = direction
        self.handle = w.HANDLE()
        self.headers = []
        self.functions = {}
        self.caps_type = InputCaps if direction == "In" else OutputCaps
        self.submit = "AddBuffer" if direction == "In" else "Write"
        signatures = {
            "GetNumDevs": [],
            "GetDevCapsW": [c.c_size_t, c.POINTER(self.caps_type), w.UINT],
            "GetErrorTextW": [w.UINT, w.LPWSTR, w.UINT],
            "Open": [c.POINTER(w.HANDLE), w.UINT, c.POINTER(PcmFormat), c.c_size_t, c.c_size_t, w.DWORD],
            "PrepareHeader": [w.HANDLE, c.POINTER(Header), w.UINT],
            "UnprepareHeader": [w.HANDLE, c.POINTER(Header), w.UINT],
            self.submit: [w.HANDLE, c.POINTER(Header), w.UINT],
            "Reset": [w.HANDLE],
            "Close": [w.HANDLE],
        }
        if direction == "In":
            signatures["Start"] = [w.HANDLE]
        else:
            signatures["Pause"] = [w.HANDLE]
            signatures["Restart"] = [w.HANDLE]
        for name, arguments in signatures.items():
            function = getattr(dll, "wave" + direction + name)
            function.argtypes = arguments
            function.restype = w.UINT
            self.functions[name] = function

    def check(self, operation, *args):
        result = self.functions[operation](*args)
        if result:
            message = c.create_unicode_buffer(256)
            self.functions["GetErrorTextW"](result, message, len(message))
            raise RuntimeError(f"wave{self.direction}{operation}: {message.value} ({result})")

    def list(self):
        entries = []
        for index in range(self.functions["GetNumDevs"]()):
            caps = self.caps_type()
            self.check("GetDevCapsW", index, c.byref(caps), c.sizeof(caps))
            entries.append((index, caps.name))
        return entries

    def open(self, index, format_info):
        self.check("Open", c.byref(self.handle), index, c.byref(format_info), 0, 0, 0)

    def queue(self, payload):
        if isinstance(payload, int):
            buffer = c.create_string_buffer(payload)
        else:
            buffer = c.create_string_buffer(payload, len(payload))
        header = Header()
        header.data = c.addressof(buffer)
        header.capacity = len(buffer)
        self.check("PrepareHeader", self.handle, c.byref(header), c.sizeof(header))
        self.headers.append((header, buffer))
        self.check(self.submit, self.handle, c.byref(header), c.sizeof(header))

    def done(self):
        return all(header.flags & 1 for header, _ in self.headers)

    def reset(self):
        self.check("Reset", self.handle)

    def recorded(self):
        return b"".join(buffer.raw[:header.recorded] for header, buffer in self.headers)

    def close(self):
        if not self.handle:
            return
        for command, values in [
            ("Reset", [(self.handle,)]),
            ("UnprepareHeader", [
                (self.handle, c.byref(header), c.sizeof(header)) for header, _ in self.headers
            ]),
            ("Close", [(self.handle,)]),
        ]:
            for args in values:
                result = self.functions[command](*args)
                if result:
                    print(f"Warning: wave{self.direction}{command} returned {result}", file=sys.stderr)


def select_route(inputs, outputs):
    input_matches = [item for item in inputs if item[1].casefold().startswith("cable output ")]
    output_matches = [item for item in outputs if item[1].casefold().startswith("cable input ")]
    if len(input_matches) != 1 or len(output_matches) != 1:
        raise ValueError("CABLE Input / CABLE Output: expected exactly one endpoint in each direction; found "
                         f"{len(output_matches)} playback and {len(input_matches)} capture. No device opened.")
    return input_matches[0], output_matches[0]


def play_and_capture(capture, playback, input_device, output_device, rate, payload):
    frame_bytes = 2
    chunk_size = rate * frame_bytes
    duration = len(payload) / chunk_size
    lead, tail = .65, .85
    format_info = PcmFormat(1, 1, rate, chunk_size, frame_bytes, 16, 0)
    try:
        capture.open(input_device[0], format_info)
        playback.open(output_device[0], format_info)
        playback.check("Pause", playback.handle)
        capture_bytes = int((duration + lead + tail + 2) * rate) * frame_bytes
        for start in range(0, capture_bytes, chunk_size):
            capture.queue(min(chunk_size, capture_bytes - start))
        for start in range(0, len(payload), chunk_size):
            playback.queue(payload[start:start + chunk_size])
        print(f"Capturing from {input_device[1]!r}, playing {duration:.3f} s to {output_device[1]!r}.", flush=True)
        capture.check("Start", capture.handle)
        time.sleep(lead)
        playback.check("Restart", playback.handle)
        deadline = time.monotonic() + duration + 8
        while not playback.done():
            if time.monotonic() > deadline:
                raise RuntimeError("Timed out waiting for playback")
            time.sleep(.025)
        time.sleep(tail)
        capture.reset()
        return capture.recorded()
    finally:
        playback.close()
        capture.close()


def dbfs(value):
    return f"{20 * math.log10(value / 32768):.1f}" if value else "-inf"


def compare_waveforms(source, recorded, rate):
    import numpy as np
    ref = np.frombuffer(source, dtype="<i2").astype(float)
    actual = np.frombuffer(recorded, dtype="<i2").astype(float)
    if not len(actual):
        raise RuntimeError("Capture returned no samples")
    print(f"Capture {len(actual) / rate:.3f} s, RMS {dbfs(float(np.sqrt(np.mean(actual ** 2))))} dBFS, "
          f"peak {dbfs(float(np.max(np.abs(actual))))} dBFS")
    width = min(2 * rate, len(ref) // 2)
    results = []
    for position in np.linspace(0, len(ref) - width, num=7):
        start = int(position)
        template = ref[start:start + width]
        template = template - np.mean(template)
        energy = np.linalg.norm(template)
        if energy < 1500:
            continue
        segment = actual[start:start + width + 3 * rate]
        if len(segment) < width:
            continue
        fftlen = 1 << (len(segment) + width - 2).bit_length()
        product = np.fft.rfft(segment, fftlen) * np.fft.rfft(template[::-1], fftlen)
        numerator = np.fft.irfft(product, fftlen)[width - 1:len(segment)]
        prefix = np.concatenate(([0.0], np.cumsum(segment)))
        squares = np.concatenate(([0.0], np.cumsum(segment ** 2)))
        sums = prefix[width:] - prefix[:-width]
        power = squares[width:] - squares[:-width] - sums ** 2 / width
        denom = energy * np.sqrt(np.maximum(0.0, power))
        correlations = np.divide(numerator, denom, out=np.zeros_like(numerator), where=denom > 1e-8)
        offset = int(np.argmax(np.abs(correlations)))
        score = min(1.0, abs(float(correlations[offset])))
        results.append((start / rate, offset / rate, score))
    for location, delay, score in results:
        print(f"  Reference {location:5.1f} s  capture offset {delay:5.3f} s  correlation {score:.3f}")
    matched = [delay for _, delay, score in results if score >= 0.50]
    if len(matched) >= min(2, len(results)) and matched and max(matched) - min(matched) < 0.100:
        print(f"PASS: {len(matched)} of {len(results)} reference windows matched at a consistent delay.")
        return 0
    print("FAIL: captured waveform did not match the reference at a consistent delay.")
    return 1


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fixture", nargs="?", type=Path)
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--seconds", type=float, help="Limit playback to an initial number of seconds")
    parser.add_argument("--save", type=Path, help="Write the captured signal to an optional new scratch WAV")
    args = parser.parse_args()
    capture, playback = Device("In"), Device("Out")
    inputs, outputs = capture.list(), playback.list()
    print("Playback endpoints:", outputs, flush=True)
    print("Capture endpoints:", inputs, flush=True)
    if args.list:
        return 0
    if args.fixture is None:
        parser.error("provide a fixture WAV or --list")
    try:
        input_device, output_device = select_route(inputs, outputs)
    except ValueError as error:
        print(error, file=sys.stderr)
        return 2
    with wave.open(str(args.fixture), "rb") as source:
        if (source.getnchannels(), source.getsampwidth(), source.getcomptype()) != (1, 2, "NONE"):
            parser.error("fixture must be uncompressed mono PCM with 16-bit samples")
        rate = source.getframerate()
        frames = source.getnframes()
        if args.seconds is not None:
            if not math.isfinite(args.seconds) or args.seconds < 1:
                parser.error("--seconds must be at least one")
            frames = min(frames, int(rate * args.seconds))
        if frames < rate:
            parser.error("fixture must contain at least 1 second of audio")
        payload = source.readframes(frames)
    recorded = play_and_capture(capture, playback, input_device, output_device, rate, payload)
    if args.save:
        with args.save.open("xb") as file:
            with wave.open(file, "wb") as output:
                output.setparams((1, 2, rate, 0, "NONE", "not compressed"))
                output.writeframes(recorded)
        print(f"Scratch capture: {args.save}")
    return compare_waveforms(payload, recorded, rate)


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    try:
        raise SystemExit(main())
    except (OSError, RuntimeError, wave.Error) as exc:
        print(f"Probe error: {exc}", file=sys.stderr)
        raise SystemExit(3)
