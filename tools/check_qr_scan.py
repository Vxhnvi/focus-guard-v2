#!/usr/bin/env python3
"""
Scans qr.js's output with a real QR decoder.

tests/test_qr.mjs proves the encoder is internally correct - the codewords are
valid Reed-Solomon, the format bits are the published ones, and a decoder
written from the specification recovers the payload. That is necessary but not
sufficient: it is still my own arithmetic checking my own arithmetic.

This is the independent check. It renders each symbol to a bitmap and hands it
to OpenCV's QRCodeDetector, which knows nothing about this project. If OpenCV
reads the payload back, a phone camera will too.

Two kinds of result, kept deliberately separate:

  Gates      Conditions a correct symbol must survive: several module sizes,
             blur, JPEG, downscaling, exact quarter turns, a perspective warp,
             and camera noise. Any failure here is a real defect.

  Envelope   Rates, not gates. Rotation at arbitrary angles resamples a hard
             edged bitmap and can alias into moire that defeats the *locator*
             at particular angle and pitch coincidences - with the payload
             provably intact. That measures OpenCV's tolerance, not this
             encoder, so it is reported rather than enforced.

Optional: needs numpy and opencv. Skips cleanly if they are missing.
    python3 tools/check_qr_scan.py
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

try:
    import cv2
    import numpy as np
except ImportError as exc:  # pragma: no cover - environment dependent
    print(f"skipped: needs numpy and opencv ({exc.name} missing)")
    print("  install with: pip install numpy opencv-python-headless")
    sys.exit(0)


def load_symbols():
    """Ask qr.js itself for the matrices, so nothing is reimplemented here."""
    out = subprocess.run(
        ["node", str(ROOT / "tools" / "dump_qr.mjs")],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=True,
    )
    return [json.loads(line) for line in out.stdout.splitlines() if line.strip()]


def render(sym, module_px=8, quiet=6):
    """Matrix to a bitmap, quiet zone included.

    The default quiet zone matches qrToSvg's, so this measures what users
    actually get rather than a best case.
    """
    size = sym["size"]
    mods = np.array(sym["modules"], dtype=np.uint8).reshape(size, size)
    # 1 means dark, and an image wants 0 for black.
    cells = np.where(mods == 1, 0, 255).astype(np.uint8)
    grid = np.kron(cells, np.ones((module_px, module_px), dtype=np.uint8))
    pad = quiet * module_px
    return cv2.copyMakeBorder(grid, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=255)


# ------------------------------------------------------------- degradations


def quarter_turn(img, turns):
    """Exact 90 degree rotation - a pixel permutation, so nothing is resampled."""
    for _ in range(turns % 4):
        img = cv2.rotate(img, cv2.ROTATE_90_CLOCKWISE)
    return img


def rotate(img, degrees, module_px=8):
    """Free rotation onto a canvas grown to fit, so corners are not clipped.

    Followed by a lens-scale blur: resampling a hard-edged bitmap with no low
    pass filter produces aliasing that no optical system creates, and the blur
    is what makes the image physically plausible rather than a concession.
    """
    h, w = img.shape
    rad = np.deg2rad(degrees)
    nw = int(abs(w * np.cos(rad)) + abs(h * np.sin(rad))) + 2
    nh = int(abs(w * np.sin(rad)) + abs(h * np.cos(rad))) + 2
    m = cv2.getRotationMatrix2D((w / 2, h / 2), degrees, 1.0)
    m[0, 2] += (nw - w) / 2
    m[1, 2] += (nh - h) / 2
    out = cv2.warpAffine(
        img, m, (nw, nh), flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT, borderValue=255,
    )
    return cv2.GaussianBlur(out, (3, 3), max(0.5, module_px / 12))


def perspective(img, tilt=0.18):
    """As if the phone were held at an angle to the screen."""
    h, w = img.shape
    pad = int(max(h, w) * 0.25)
    img = cv2.copyMakeBorder(img, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=255)
    h, w = img.shape
    dx, dy = w * tilt, h * tilt * 0.5
    src = np.float32([[0, 0], [w, 0], [w, h], [0, h]])
    dst = np.float32([[dx, dy], [w - dx * 0.3, 0], [w, h - dy], [dx * 0.5, h]])
    m = cv2.getPerspectiveTransform(src, dst)
    out = cv2.warpPerspective(
        img, m, (w, h), flags=cv2.INTER_LINEAR,
        borderMode=cv2.BORDER_CONSTANT, borderValue=255,
    )
    return cv2.GaussianBlur(out, (3, 3), 0.8)


def jpeg(img, quality=40):
    ok, buf = cv2.imencode(".jpg", img, [int(cv2.IMWRITE_JPEG_QUALITY), quality])
    assert ok
    return cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)


def shrink(img, factor=0.4):
    h, w = img.shape
    return cv2.resize(img, (int(w * factor), int(h * factor)), interpolation=cv2.INTER_AREA)


def noisy(img, sigma=12, seed=0):
    rng = np.random.default_rng(seed)
    out = img.astype(np.int16) + rng.normal(0, sigma, img.shape).astype(np.int16)
    return np.clip(out, 0, 255).astype(np.uint8)


# --------------------------------------------------------------------- gates

GATES = [
    ("pristine, 8px modules", 8, lambda im: im),
    ("tiny, 2px modules", 2, lambda im: im),
    ("small, 4px modules", 4, lambda im: im),
    ("large, 16px modules", 16, lambda im: im),
    ("gaussian blur", 8, lambda im: cv2.GaussianBlur(im, (5, 5), 0)),
    ("heavy blur", 12, lambda im: cv2.GaussianBlur(im, (9, 9), 0)),
    ("quarter turn", 8, lambda im: quarter_turn(im, 1)),
    ("half turn", 8, lambda im: quarter_turn(im, 2)),
    ("three quarter turn", 8, lambda im: quarter_turn(im, 3)),
    ("photographed at an angle", 10, perspective),
    ("jpeg quality 40", 8, jpeg),
    ("jpeg quality 15", 12, lambda im: jpeg(im, 15)),
    ("downscaled to 40 percent", 10, shrink),
    ("blur then jpeg", 10, lambda im: jpeg(cv2.GaussianBlur(im, (5, 5), 0), 30)),
    ("inverted contrast is rejected", 8, lambda im: 255 - im),  # sanity: see below
]

# Sensor noise is a random draw, so one seed proves nothing either way. Each of
# these runs every seed and demands a clean sweep.
NOISE_SEEDS = 16
NOISE_GATES = [
    ("sensor noise, sigma 8", 8, 8, False),
    ("sensor noise, sigma 12", 8, 12, False),
    ("blur plus noise, sigma 12", 10, 12, True),
]

ENVELOPE_SIGMAS = (20, 28, 40)
QUIET_WIDTHS = (2, 4, 6, 8)
# A 6 degree step over the full circle is enough to show the shape of the
# curve; finer sweeps cost minutes and say the same thing.
SWEEP_STEP = 6
SWEEP_SIZES = (8, 12)


def main():
    symbols = load_symbols()
    det = cv2.QRCodeDetector()

    def reads(img, sym):
        return det.detectAndDecode(img)[0] == sym["text"]

    rows = []
    failures = []

    for label, px, transform in GATES:
        # A white-on-black QR is not a QR; if the detector "read" one, this
        # whole harness would be proving nothing.
        expect = "inverted" not in label
        ok = 0
        for sym in symbols:
            if reads(transform(render(sym, module_px=px)), sym) == expect:
                ok += 1
            else:
                failures.append(f"{label}: v{sym['version']} mask {sym['mask']}, {len(sym['text'])} bytes")
        rows.append((label, ok, len(symbols)))

    for label, px, sigma, blur in NOISE_GATES:
        ok = attempts = 0
        for sym in symbols:
            base = render(sym, module_px=px)
            if blur:
                base = cv2.GaussianBlur(base, (5, 5), 0)
            for seed in range(NOISE_SEEDS):
                attempts += 1
                if reads(noisy(base, sigma=sigma, seed=seed), sym):
                    ok += 1
                else:
                    failures.append(
                        f"{label}: v{sym['version']} mask {sym['mask']}, "
                        f"{len(sym['text'])} bytes, seed {seed}"
                    )
        rows.append((label, ok, attempts))

    width = max(len(r[0]) for r in rows)
    print("independent scan of qr.js output, via OpenCV QRCodeDetector")
    print(f"{len(symbols)} symbols spanning versions 1-6\n" + "-" * 72)
    for label, ok, total in rows:
        print(f"  {'PASS' if ok == total else 'FAIL'}  {label.ljust(width)}  {ok}/{total}")
    print("-" * 72)

    print("\n  envelope, reported not enforced")

    print(f"\n    free rotation, 0-357 degrees in {SWEEP_STEP} degree steps:")
    for px in SWEEP_SIZES:
        ok = attempts = 0
        for sym in symbols:
            base = render(sym, module_px=px)
            for angle in range(0, 360, SWEEP_STEP):
                attempts += 1
                ok += reads(rotate(base, angle, module_px=px), sym)
        print(f"      {px:>2}px modules: {ok}/{attempts} ({100 * ok / attempts:.1f}%)")

    print("\n    camera noise past the enforced bar:")
    for sigma in ENVELOPE_SIGMAS:
        ok = attempts = 0
        for sym in symbols:
            base = render(sym, module_px=8)
            for seed in range(NOISE_SEEDS):
                attempts += 1
                ok += reads(noisy(base, sigma=sigma, seed=seed), sym)
        print(f"      sigma {sigma:>2}: {ok}/{attempts} ({100 * ok / attempts:.1f}%)")

    print("\n    quiet zone width at sigma 12 - why the shipped default is 6")
    print("    modules rather than the specification's minimum of 4:")
    for quiet in QUIET_WIDTHS:
        ok = attempts = 0
        for sym in symbols:
            base = render(sym, module_px=8, quiet=quiet)
            for seed in range(NOISE_SEEDS):
                attempts += 1
                ok += reads(noisy(base, sigma=12, seed=seed), sym)
        print(f"      {quiet} modules: {ok}/{attempts} ({100 * ok / attempts:.1f}%)")

    if failures:
        print(f"\n{len(failures)} gate failures:")
        for f in failures[:20]:
            print(f"  {f}")
        if len(failures) > 20:
            print(f"  ...and {len(failures) - 20} more")
        return 1

    print("\n  every symbol cleared every gate")
    return 0


if __name__ == "__main__":
    sys.exit(main())
