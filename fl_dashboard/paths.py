"""Stable application resource paths, independent of the working directory."""
from pathlib import Path

APP_ROOT = Path(__file__).resolve().parent.parent
TEMPLATES = APP_ROOT / "web" / "templates"
ASSETS = APP_ROOT / "web" / "assets"
EXAMPLES = APP_ROOT / "examples"

# Exact request paths only: never expose the source tree or join arbitrary URLs.
def react_script(page):
    return f"/assets/react/{page}.js"


PUBLIC_SCRIPTS = frozenset({"/assets/topbar-actions.js", "/assets/overview-export.js",
                            react_script("devices"), react_script("project")})
LOCAL_SCRIPTS = PUBLIC_SCRIPTS | {react_script(page) for page in (
    "access_shares", "sessions", "workflow", "overview", "tasks", "runs")}


def installed_script(allowed_path):
    return ASSETS / allowed_path.removeprefix("/assets/")
