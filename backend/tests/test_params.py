import pytest
from pydantic import ValidationError

from stencil.params import MAT_SIZES_MM, Params


def test_defaults():
    p = Params()
    assert (p.width_mm, p.margin_mm, p.num_layers) == (250, 15, 4)
    assert (p.min_cut_mm, p.min_wall_mm, p.speck_mm2, p.bridge_mm) == (1.5, 2.0, 3.0, 2.0)
    assert p.mode == "photo" and p.tone_cuts is None
    assert MAT_SIZES_MM == [(305, 305), (305, 610)]


def test_rejects_out_of_range():
    with pytest.raises(ValidationError):
        Params(num_layers=9)
    with pytest.raises(ValidationError):
        Params(mode="other")
