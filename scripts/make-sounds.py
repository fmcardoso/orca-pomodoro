#!/usr/bin/env python3
"""Synthesizes the plugin's two sounds into plugin/assets/sounds/ (16-bit mono WAV).

- timer-ring.wav: a mechanical kitchen timer, a small bell struck fast by a clapper, twice.
- chime.wav: three soft ascending notes, for the end of a break.

Both are generated here from sine waves, so the plugin ships no third-party audio.
Run from the repository root: python3 scripts/make-sounds.py (needs numpy).
"""
import wave
from pathlib import Path

import numpy as np

RATE = 22050
OUT = Path(__file__).resolve().parent.parent / "plugin" / "assets" / "sounds"


def bell_strike(t: np.ndarray, base: float) -> np.ndarray:
    """One clapper hit on a small bell: inharmonic partials, the high ones dying first."""
    partials = [(1.0, 1.0, 0.35), (2.32, 0.55, 0.18), (4.25, 0.3, 0.08), (6.8, 0.12, 0.04)]
    out = np.zeros_like(t)
    for ratio, amp, decay in partials:
        out += amp * np.exp(-t / decay) * np.sin(2 * np.pi * base * ratio * t)
    # A short click as the clapper touches the bell.
    out += 0.25 * np.exp(-t / 0.002) * np.sin(2 * np.pi * 3100 * t)
    return out


def timer_ring() -> np.ndarray:
    rng = np.random.default_rng(7)
    burst_s, gap_s, hits_per_s, base = 1.15, 0.35, 26.0, 2350.0
    total = int(RATE * (2 * burst_s + gap_s + 0.6))
    out = np.zeros(total)
    for start_s in (0.0, burst_s + gap_s):
        n_hits = int(burst_s * hits_per_s)
        for i in range(n_hits):
            at = start_s + i / hits_per_s + rng.uniform(-0.003, 0.003)
            begin = max(0, int(at * RATE))
            t = np.arange(total - begin) / RATE
            # Hits alternate between the two sides of the bell, slightly different in strength.
            strength = (0.85 if i % 2 else 1.0) * rng.uniform(0.9, 1.0)
            # The spring runs down: the last hits of a burst get softer.
            strength *= 1.0 - 0.35 * (i / n_hits) ** 2
            out[begin:] += strength * bell_strike(t, base)
    return out


def chime() -> np.ndarray:
    notes = [880.0, 1108.73, 1318.51]  # A5, C#6, E6
    step_s, total_s = 0.17, 1.6
    total = int(RATE * total_s)
    out = np.zeros(total)
    for i, f in enumerate(notes):
        begin = int(i * step_s * RATE)
        t = np.arange(total - begin) / RATE
        attack = np.minimum(1.0, t / 0.006)
        tone = np.sin(2 * np.pi * f * t) + 0.25 * np.exp(-t / 0.08) * np.sin(2 * np.pi * 4 * f * t)
        out[begin:] += (0.8 + 0.1 * i) * attack * np.exp(-t / 0.45) * tone
    return out


def write(name: str, samples: np.ndarray, peak_db: float) -> None:
    fade = int(0.05 * RATE)
    samples = samples.copy()
    samples[-fade:] *= np.linspace(1.0, 0.0, fade)
    samples *= 10 ** (peak_db / 20) / np.max(np.abs(samples))
    pcm = (samples * 32767).astype("<i2")
    OUT.mkdir(parents=True, exist_ok=True)
    with wave.open(str(OUT / name), "wb") as f:
        f.setnchannels(1)
        f.setsampwidth(2)
        f.setframerate(RATE)
        f.writeframes(pcm.tobytes())
    print(f"{OUT / name}: {len(pcm) / RATE:.2f} s")


if __name__ == "__main__":
    write("timer-ring.wav", timer_ring(), -1.0)
    write("chime.wav", chime(), -3.0)
