"""Generate Focus Guard icons offline (no network, no downloaded assets)."""
from PIL import Image, ImageDraw

SS = 8  # supersample factor
BASE = 128
S = BASE * SS

BRAND_TOP = (99, 91, 255)
BRAND_BOT = (76, 29, 210)
WHITE = (255, 255, 255, 255)
PUPIL = (49, 40, 140, 255)


def rounded_mask(size, radius):
    m = Image.new("L", (size, size), 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def gradient(size, top, bottom):
    g = Image.new("RGB", (1, size))
    px = g.load()
    for y in range(size):
        t = y / max(1, size - 1)
        px[0, y] = tuple(round(a + (b - a) * t) for a, b in zip(top, bottom))
    return g.resize((size, size), Image.BILINEAR)


img = Image.new("RGBA", (S, S), (0, 0, 0, 0))
img.paste(gradient(S, BRAND_TOP, BRAND_BOT), (0, 0))
img.putalpha(rounded_mask(S, int(S * 0.235)))

d = ImageDraw.Draw(img)
cx, cy = S / 2, S * 0.455

# Eye: wide white ellipse, deliberately simple so it survives 16px.
ew, eh = S * 0.62, S * 0.375
d.ellipse([cx - ew / 2, cy - eh / 2, cx + ew / 2, cy + eh / 2], fill=WHITE)

# Pupil.
pr = S * 0.118
d.ellipse([cx - pr, cy - pr, cx + pr, cy + pr], fill=PUPIL)

# Catchlight, so it reads as a lens rather than a dot.
hr = S * 0.038
d.ellipse([cx - pr * 0.45 - hr, cy - pr * 0.45 - hr,
           cx - pr * 0.45 + hr, cy - pr * 0.45 + hr], fill=WHITE)

# Book/desk bar underneath: hints "study" without adding visual noise.
bw, bh = S * 0.40, S * 0.055
by = S * 0.775
d.rounded_rectangle([cx - bw / 2, by - bh / 2, cx + bw / 2, by + bh / 2],
                    radius=bh / 2, fill=WHITE)

img = img.resize((BASE, BASE), Image.LANCZOS)

out = "/sessions/sweet-wonderful-carson/mnt/outputs/focus-guard/icons"
for size in (128, 48, 32, 16):
    img.resize((size, size), Image.LANCZOS).save(f"{out}/icon{size}.png")
    print(f"wrote icon{size}.png")
