"""Processing parameters shared by the API and the pipeline. All lengths in mm."""
from typing import Literal

from pydantic import BaseModel, Field, field_validator

MAT_SIZES_MM: list[tuple[float, float]] = [(305, 305), (305, 610)]


class Adjust(BaseModel):
    """Photo adjustments applied before separation (stencil/adjust.py)."""

    rotate: Literal[0, 90, 180, 270] = 0  # clockwise quarter turns
    mirror: bool = False  # left-right, after turning
    straighten: float = Field(0.0, ge=-45, le=45)  # degrees clockwise; crops off the corners
    # x, y, w, h as fractions of the straightened picture; None = all of it
    crop: tuple[float, float, float, float] | None = None
    brightness: float = Field(0.0, ge=-1, le=1)
    contrast: float = Field(0.0, ge=-1, le=1)
    gamma: float = Field(1.0, ge=0.2, le=5)

    @field_validator("crop")
    @classmethod
    def _crop_inside(cls, v):
        if v is None:
            return v
        x, y, w, h = v
        eps = 1e-6
        if w < 0.01 or h < 0.01 or x < -eps or y < -eps or x + w > 1 + eps or y + h > 1 + eps:
            raise ValueError("crop must be inside the picture and at least 1% wide and high")
        return (max(0.0, x), max(0.0, y), min(w, 1.0 - max(0.0, x)), min(h, 1.0 - max(0.0, y)))

    def key(self) -> tuple:
        return (self.rotate, self.mirror, self.straighten, self.crop, self.brightness,
                self.contrast, self.gamma)


class Stroke(BaseModel):
    """A brush stroke in source-photo pixels (before any adjustment), so it stays on the same
    part of the picture whatever the crop, turn or detail."""

    kind: Literal["keep", "remove", "cut", "card", "flip"]
    r: float = Field(gt=0, le=20000)  # brush radius, source px
    pts: list[tuple[float, float]] = Field(min_length=1, max_length=5000)


class Background(BaseModel):
    """Background removal from marks: `keep` strokes on the subject, `remove` strokes on the
    background (later strokes win where they overlap)."""

    strokes: list[Stroke] = Field(default_factory=list, max_length=1000)
    # card: no layer paints the background; base: layer 1 paints it, the others leave it
    fill: Literal["card", "base"] = "card"

    @field_validator("strokes")
    @classmethod
    def _marks_only(cls, v):
        if any(s.kind not in ("keep", "remove") for s in v):
            raise ValueError("background strokes are keep or remove")
        return v


class Edit(BaseModel):
    """A hand edit of one layer, applied after cleanup and before bridging. `cut` / `card`
    brush strokes force cut or card; `flip` (a click, pts[0]) turns the region under it over:
    a card island becomes cut (it drops out of the sheet), a cut region becomes card. Card
    touching the image edge holds the stencil together and is never flipped."""

    layer: int = Field(ge=0, le=7)
    stroke: Stroke

    @field_validator("stroke")
    @classmethod
    def _edit_kind(cls, v):
        if v.kind not in ("cut", "card", "flip"):
            raise ValueError("edit strokes are cut, card or flip")
        return v


class Params(BaseModel):
    width_mm: float = Field(250, ge=20, le=1500)
    margin_mm: float = Field(15, ge=5, le=50)
    mode: Literal["photo", "graphic"] = "photo"
    num_layers: int = Field(4, ge=2, le=8)
    tone_cuts: list[float] | None = None
    pre_blur_mm: float = Field(0.5, ge=0, le=5)
    smooth_mm: float = Field(0.5, ge=0, le=5)
    min_cut_mm: float = Field(1.5, ge=0, le=10)
    min_wall_mm: float = Field(2.0, ge=0, le=10)
    speck_mm2: float = Field(3.0, ge=0, le=100)
    bridge_mm: float = Field(2.0, ge=0.5, le=10)
    bridges_per_island: int = Field(1, ge=1, le=3)
    bridge_hide_bias: float = Field(6.0, ge=1, le=50)
    curve_smoothness: float = Field(1.0, ge=0, le=1.334)
    substrate_color: str = "#ffffff"
    layer_colors: list[str] | None = None
    layers_enabled: list[bool] | None = None
    # per layer: swap cut and card inside the image area (spray around the shapes)
    layers_inverted: list[bool] | None = None
    # export a touch-up sheet per layer whose bridges show: holes only where they show, sprayed
    # right after that layer to fill the gaps (export and warnings only; no reprocessing)
    touchup_sheets: bool = True
    preview_max_px: int = Field(1500, ge=200, le=4000)
    adjust: Adjust = Field(default_factory=Adjust)
    background: Background = Field(default_factory=Background)
    # hand edits per layer, in order (edits for layers >= num_layers are ignored)
    edits: list[Edit] = Field(default_factory=list, max_length=2000)


class PrintOptions(BaseModel):
    """Print PDF layout (stencil/printpdf.py). Lengths in mm."""

    paper: Literal["a4", "letter", "a3", "tabloid"] = "a4"
    orientation: Literal["auto", "portrait", "landscape"] = "auto"
    # the printer's unprintable edge; nothing is drawn there
    page_margin_mm: float = Field(8.0, ge=3, le=25)
    # how much neighbouring pages share when a sheet is split across pages
    overlap_mm: float = Field(10.0, ge=0, le=30)
    # outline the cut areas instead of filling them
    ink_saver: bool = False
