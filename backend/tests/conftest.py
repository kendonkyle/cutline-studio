import pytest

from stencil import api


@pytest.fixture(autouse=True, scope="session")
def _stencil_projects(tmp_path_factory):
    """Uploads save projects to disk: keep the tests' ones out of <repo>/data."""
    api.configure_projects(tmp_path_factory.mktemp("stencil-projects"))
