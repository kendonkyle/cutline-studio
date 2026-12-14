"""Image loading and tone/colour separation into ordered classes (0 = lightest)."""
import io
import warnings
from dataclasses import dataclass

import cv2
import numpy as np
from PIL import Image, ImageOps, UnidentifiedImageError

_KMEANS_MAX_SAMPLES = 200_000
_CUT_EPS = 1e-3
MAX_IMAGE_PIXELS = 60_000_000
TOO_LARGE = "image too large (max 60 megapixels)"

Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
# Pillow warns above MAX_IMAGE_PIXELS (and only errors above 2x): treat the warning as an error.
warnings.filterwarnings("error", category=Image.DecompressionBombWarning)


@dataclass
class Separation:
    classes: np.ndarray  # HxW uint8, 0..N-1, 0 = lightest
    colors: list[str]  # "#rrggbb" mean RGB per class
    tone_cuts: list[float]  # photo: ascending N-1 cuts in [0,1]; graphic: []


def load_image(data: bytes) -> np.ndarray:
    """Decode bytes to an upright HxWx3 uint8 RGB array, alpha composited on white."""
    try:
        im = Image.open(io.BytesIO(data))
        if im.width * im.height > MAX_IMAGE_PIXELS:
            raise Image.DecompressionBombError(TOO_LARGE)
        im.load()
        im = ImageOps.exif_transpose(im)
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as e:
        raise ValueError(TOO_LARGE) from e
    except (UnidentifiedImageError, OSError, SyntaxError, ValueError) as e:
        raise ValueError("unsupported image") from e

    if im.mode in ("I", "I;16", "I;16B", "I;16L", "I;16N", "F"):
        arr = np.asarray(im, dtype=np.float64)
        scale = 255.0 / 65535.0 if arr.max(initial=0) > 255 else 1.0
        grey = np.clip(arr * scale + 0.5, 0, 255).astype(np.uint8)
        return np.ascontiguousarray(np.dstack([grey, grey, grey]))

    has_alpha = im.mode in ("RGBA", "LA", "PA") or "transparency" in im.info
    if has_alpha:
        rgba = np.asarray(im.convert("RGBA"))
        del im
        # out = round((rgb * a + 255 * (255 - a)) / 255) in uint16 (max 65025 + 127 fits)
        alpha = rgba[..., 3:4].astype(np.uint16)
        rgb = rgba[..., :3].astype(np.uint16)
        del rgba
        rgb *= alpha
        np.subtract(255, alpha, out=alpha)
        alpha *= 255
        rgb += alpha
        del alpha
        rgb += 127
        rgb //= 255
        return rgb.astype(np.uint8)
    return np.ascontiguousarray(np.asarray(im.convert("RGB"), dtype=np.uint8))


def resize_max(img: np.ndarray, max_px: int) -> np.ndarray:
    """Downscale so the long side is <= max_px (INTER_AREA). Never upscales."""
    h, w = img.shape[:2]
    long_side = max(h, w)
    if long_side <= max_px:
        return img
    s = max_px / long_side
    size = (max(1, round(w * s)), max(1, round(h * s)))
    return cv2.resize(img, size, interpolation=cv2.INTER_AREA)


def separate(
    img: np.ndarray,
    mode: str,
    num_layers: int,
    tone_cuts: list[float] | None,
    blur_px: float,
    keep: np.ndarray | None = None,
) -> Separation:
    """`keep` (background removed): tone cuts, k-means colours and layer colours come from the
    kept pixels only, so the background does not skew them; every pixel still gets a class."""
    n = int(num_layers)
    if keep is not None and not keep.any():
        keep = None
    if mode == "graphic":
        classes = _separate_graphic(_blur(img, blur_px), n, keep)
        cuts: list[float] = []
    else:
        lum = cv2.cvtColor(img, cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
        lum = _blur(lum, blur_px)
        cuts = _resolve_cuts(lum if keep is None else lum[keep], n, tone_cuts)
        # class = number of cuts > L  (brightest -> 0, darkest -> n-1)
        below = np.searchsorted(np.asarray(cuts, np.float32), lum, side="right")
        classes = (len(cuts) - below).astype(np.uint8)
    return Separation(classes=classes, colors=_class_colors(img, classes, n, keep),
                      tone_cuts=cuts)


def layer_masks(classes: np.ndarray, num_layers: int) -> list[np.ndarray]:
    return [classes >= k for k in range(num_layers)]


def _blur(a: np.ndarray, sigma: float) -> np.ndarray:
    if sigma <= 0:
        return a
    return cv2.GaussianBlur(a, (0, 0), sigmaX=float(sigma), borderType=cv2.BORDER_REFLECT)


def _resolve_cuts(lum: np.ndarray, n: int, provided: list[float] | None) -> list[float]:
    if provided is not None and len(provided) == n - 1:
        return sorted(float(np.clip(c, 0.0, 1.0)) for c in provided)
    # 256-bin histogram; bin b holds L in [b/255 - 0.5/255, b/255 + 0.5/255).
    bins = np.clip(np.rint(lum.ravel() * 255.0), 0, 255).astype(np.uint8)
    hist = np.bincount(bins, minlength=256)
    cdf = np.cumsum(hist) / max(int(hist.sum()), 1)
    nonempty = np.flatnonzero(hist)
    picks: list[int] = []
    prev = -1
    for j in range(1, n):
        b = int(np.searchsorted(cdf, j / n - 1e-12, side="left"))  # smallest cdf[b] >= j/n
        b = max(b, prev + 1)
        # leave >= n - j non-empty bins above b_j for the lighter classes (else, e.g. with
        # 60% pure white, cdf only reaches j/n in the white bin and class 0 ends up empty)
        if nonempty.size >= n:
            b = min(b, int(nonempty[nonempty.size - (n - j)]) - 1)
        # (prev, b] must contain a non-empty bin, else advance to the next non-empty one
        nxt = nonempty[nonempty > prev]
        if nxt.size and nxt[0] > b:
            b = int(nxt[0])
        picks.append(min(b, 255))
        prev = b
    # cut_j = (b_j + 0.5)/255: bin b_j is on the darker side (class = number of cuts > L)
    cuts = np.array([(b + 0.5) / 255.0 for b in picks], np.float64)
    for i in range(1, len(cuts)):  # strictly ascending (only bites when bins ran out)
        cuts[i] = max(cuts[i], cuts[i - 1] + _CUT_EPS)
    for i in range(len(cuts) - 1, -1, -1):  # keep within [0,1]
        cuts[i] = min(cuts[i], 1.0 - (len(cuts) - 1 - i) * _CUT_EPS)
    for i in range(len(cuts)):
        cuts[i] = max(cuts[i], 0.0)
    return [float(c) for c in cuts]


def _separate_graphic(img: np.ndarray, n: int, keep: np.ndarray | None = None) -> np.ndarray:
    lab = cv2.cvtColor(img, cv2.COLOR_RGB2Lab).reshape(-1, 3).astype(np.float32)
    pool = lab if keep is None else lab[keep.ravel()]
    total = pool.shape[0]
    if total > _KMEANS_MAX_SAMPLES:
        idx = np.random.default_rng(0).choice(total, _KMEANS_MAX_SAMPLES, replace=False)
        sample = pool[idx]
    else:
        sample = pool

    # 8-bit Lab values pack losslessly into one int; if there are <= n distinct
    # colours, use them directly (k-means can't produce n distinct clusters anyway).
    packed = np.unique(sample.astype(np.int32) @ np.array([65536, 256, 1], np.int32))
    if packed.size <= n:
        centers = np.stack([packed >> 16, (packed >> 8) & 255, packed & 255], 1).astype(np.float32)
    else:
        cv2.setRNGSeed(0)
        criteria = (cv2.TERM_CRITERIA_EPS + cv2.TERM_CRITERIA_MAX_ITER, 20, 0.5)
        _, _, centers = cv2.kmeans(sample, n, None, criteria, 3, cv2.KMEANS_PP_CENTERS)

    # order clusters lightest (highest L*) first
    centers = centers[np.argsort(-centers[:, 0], kind="stable")]
    # nearest centre: argmin ||x||^2 - 2 x.c + ||c||^2  (||x||^2 constant per row)
    d = (centers * centers).sum(1)[None, :] - 2.0 * (lab @ centers.T)
    return d.argmin(1).astype(np.uint8).reshape(img.shape[:2])


def _class_colors(img: np.ndarray, classes: np.ndarray, n: int,
                  keep: np.ndarray | None = None) -> list[str]:
    flat = classes.ravel()
    rgb = img.reshape(-1, 3)
    if keep is not None:
        flat, rgb = flat[keep.ravel()], rgb[keep.ravel()]
    counts = np.bincount(flat, minlength=n)[:n]
    sums = np.stack([np.bincount(flat, weights=rgb[:, c], minlength=n)[:n] for c in range(3)], 1)
    colors = []
    for k in range(n):
        if counts[k]:
            r, g, b = np.clip(np.round(sums[k] / counts[k]), 0, 255).astype(int)
        else:
            r = g = b = round(255 * (1 - k / max(n - 1, 1)))
        colors.append(f"#{r:02x}{g:02x}{b:02x}")
    return colors
