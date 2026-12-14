"""Paint by Numbers parameters. Lengths in mm at the printed size (width_mm)."""
import re

from pydantic import BaseModel, Field, field_validator

_HEX = re.compile(r"^#[0-9a-fA-F]{6}$")


class Params(BaseModel):
    """Everything that changes the regions; any change re-runs (part of) the pipeline."""

    width_mm: float = Field(400, ge=50, le=2000)  # printed width of the picture
    detail_px: int = Field(1200, ge=400, le=2400)  # processing resolution (long side)
    num_colors: int = Field(16, ge=2, le=40)
    smooth_mm: float = Field(1.0, ge=0, le=10)  # edge-preserving smoothing before colour reduction
    min_area_mm2: float = Field(10, ge=1, le=1000)  # smaller regions are merged into neighbours
    min_width_mm: float = Field(2.0, ge=0, le=30)  # narrower regions are merged (room for a number)
    border_smoothing: int = Field(2, ge=0, le=6)  # 0 = pixel edges; more = rounder outlines


class Style(BaseModel):
    """How the template is drawn. Rendered in the browser for the preview; used for export."""

    line_mm: float = Field(0.25, ge=0.05, le=2)
    line_color: str = "#8c8c8c"
    font_mm: float = Field(3.0, ge=1, le=15)  # largest number size; small regions get smaller ones
    tint: float = Field(0.0, ge=0, le=1)  # colour hint in the template (0 = white)
    legend: bool = True  # colour key below the picture
    palette: list[str] | None = None  # per-number colour overrides (same order as the palette)

    @field_validator("line_color")
    @classmethod
    def _hex(cls, v: str) -> str:
        if not _HEX.match(v):
            raise ValueError("must be #rrggbb")
        return v.lower()

    @field_validator("palette")
    @classmethod
    def _hexes(cls, v: list[str] | None) -> list[str] | None:
        if v is None:
            return v
        if len(v) > 64 or not all(isinstance(c, str) and _HEX.match(c) for c in v):
            raise ValueError("palette must be a list of #rrggbb colours")
        return [c.lower() for c in v]
