#!/usr/bin/env python3
"""Build the Orrery app icon: a ringed glass world on the house squircle.

Same construction as the Codex / Hangar / Dissolve icons (dark squircle,
drifting colour glows, one glass glyph with a specular highlight) so all of
them read as one set. The glyph mirrors the in-app hero mark: a lit sphere
with a terminator, cut by an inclined ring.
"""
import math
import os

from PIL import Image, ImageDraw, ImageFilter

S = 1024
SS = 4
W = S * SS

PURPLE = (127, 90, 240)
PURPLE_LT = (169, 139, 255)
CYAN = (44, 211, 225)
ICE = (191, 233, 255)
GOLD = (255, 209, 102)
INK = (11, 16, 36)
INK_2 = (6, 8, 17)


def lerp(a, b, t):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))


def vertical_gradient(size, stops):
    w, h = size
    img = Image.new("RGB", (1, h))
    px = img.load()
    for y in range(h):
        t = y / max(1, h - 1)
        for i in range(len(stops) - 1):
            p0, c0 = stops[i]
            p1, c1 = stops[i + 1]
            if p0 <= t <= p1:
                px[0, y] = lerp(c0, c1, (t - p0) / max(1e-6, p1 - p0))
                break
        else:
            px[0, y] = stops[-1][1]
    return img.resize((w, h), Image.BILINEAR)


def rounded_mask(size, radius):
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1],
                                        radius=radius, fill=255)
    return m


# ---------------------------------------------------------------- background
bg = vertical_gradient((W, W), [(0.0, (27, 18, 64)), (0.55, INK), (1.0, INK_2)])
glow = Image.new("RGB", (W, W), (0, 0, 0))
gd = ImageDraw.Draw(glow)
gd.ellipse([-W * 0.25, -W * 0.30, W * 0.55, W * 0.40], fill=(70, 40, 150))
gd.ellipse([W * 0.55, W * 0.10, W * 1.35, W * 0.95], fill=(10, 90, 105))
glow = glow.filter(ImageFilter.GaussianBlur(W * 0.10))
bg = Image.blend(bg, glow, 0.55)

icon = Image.new("RGBA", (W, W), (0, 0, 0, 0))
icon.paste(bg, (0, 0), rounded_mask((W, W), int(W * 0.225)))

edge = Image.new("RGBA", (W, W), (0, 0, 0, 0))
ImageDraw.Draw(edge).rounded_rectangle(
    [W * 0.012, W * 0.012, W * 0.988, W * 0.988],
    radius=int(W * 0.215), outline=(255, 255, 255, 60), width=int(W * 0.006))
icon = Image.alpha_composite(icon, edge)

cx = cy = W * 0.5
R = W * 0.235
TILT = -22.0


def ring_layer(rx_out, rx_in, ry_out, ry_in, colour, only_back):
    """One elliptical ring band, split so the planet can sit between the half
    that passes behind it and the half that passes in front."""
    layer = Image.new("RGBA", (W, W), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    d.ellipse([cx - rx_out, cy - ry_out, cx + rx_out, cy + ry_out], fill=colour)
    d.ellipse([cx - rx_in, cy - ry_in, cx + rx_in, cy + ry_in], fill=(0, 0, 0, 0))
    # Keep either the top (behind) or bottom (in front) half.
    cut = Image.new("L", (W, W), 255)
    ImageDraw.Draw(cut).rectangle(
        [0, cy, W, W] if only_back else [0, 0, W, cy], fill=0)
    layer.putalpha(Image.composite(layer.split()[3], Image.new("L", (W, W), 0), cut))
    return layer.rotate(TILT, resample=Image.BICUBIC, center=(cx, cy))


RX_O, RX_I = W * 0.445, W * 0.300
RY_O, RY_I = W * 0.150, W * 0.101

# ---------------------------------------------------------------- ring: behind
icon = Image.alpha_composite(icon, ring_layer(RX_O, RX_I, RY_O, RY_I, (206, 190, 232, 190), True))

# ---------------------------------------------------------------- the world
sphere_mask = Image.new("L", (W, W), 0)
ImageDraw.Draw(sphere_mask).ellipse([cx - R, cy - R, cx + R, cy + R], fill=255)

body = vertical_gradient((W, W), [
    (0.0, ICE), (0.30, PURPLE_LT), (0.58, PURPLE), (0.82, CYAN), (1.0, (120, 210, 220)),
])
icon.paste(body, (0, 0), sphere_mask)

# Terminator: the unlit crescent on the lower right, the same read the app's
# own lighting gives the globe.
night = Image.new("RGBA", (W, W), (0, 0, 0, 0))
ImageDraw.Draw(night).ellipse(
    [cx - R * 0.34, cy - R * 0.92, cx + R * 1.5, cy + R * 1.08], fill=(6, 9, 24, 165))
night = night.filter(ImageFilter.GaussianBlur(W * 0.022))
icon = Image.alpha_composite(icon, Image.composite(
    night, Image.new("RGBA", (W, W), (0, 0, 0, 0)), sphere_mask))

# Specular highlight on the lit limb.
spec = Image.new("RGBA", (W, W), (0, 0, 0, 0))
ImageDraw.Draw(spec).ellipse(
    [cx - R * 0.72, cy - R * 0.78, cx - R * 0.10, cy - R * 0.20], fill=(255, 255, 255, 150))
spec = spec.filter(ImageFilter.GaussianBlur(W * 0.016))
icon = Image.alpha_composite(icon, Image.composite(
    spec, Image.new("RGBA", (W, W), (0, 0, 0, 0)), sphere_mask))

# ---------------------------------------------------------------- ring: front
icon = Image.alpha_composite(icon, ring_layer(RX_O, RX_I, RY_O, RY_I, (226, 212, 245, 225), False))

# A small companion body, the "orrery" part - this is a model of a system.
moon = Image.new("RGBA", (W, W), (0, 0, 0, 0))
md = ImageDraw.Draw(moon)
mx, my = cx + W * 0.335, cy - W * 0.255
md.ellipse([mx - W * 0.030, my - W * 0.030, mx + W * 0.030, my + W * 0.030], fill=GOLD + (255,))
moon = moon.filter(ImageFilter.GaussianBlur(W * 0.0016))
icon = Image.alpha_composite(icon, moon)

icon = icon.resize((S, S), Image.LANCZOS)

out_dir = os.path.dirname(os.path.abspath(__file__))
iconset = os.path.join(out_dir, "AppIcon.iconset")
os.makedirs(iconset, exist_ok=True)
for size in (16, 32, 128, 256, 512):
    icon.resize((size, size), Image.LANCZOS).save(os.path.join(iconset, f"icon_{size}x{size}.png"))
    icon.resize((size * 2, size * 2), Image.LANCZOS).save(os.path.join(iconset, f"icon_{size}x{size}@2x.png"))
icon.save(os.path.join(out_dir, "icon_preview.png"))
print("iconset written:", iconset)
