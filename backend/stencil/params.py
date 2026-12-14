"""Processing parameters shared by the API and the pipeline. All lengths in mm."""
from typing import Literal

from pydantic import BaseModel, Field

MAT_SIZES_MM: list[tuple[float, float]] = [(305, 305), (305, 610)]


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
