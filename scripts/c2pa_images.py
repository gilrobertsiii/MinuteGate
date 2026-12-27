"""Shared constants for C2PA-preserving AVIF/WebP web variants (MG-22).

The six Grok Imagine JPEGs in site/images/ are byte-for-byte frozen. Widths
match the responsive srcset used on MinuteGate PR #17 (42 AVIF/WebP copies).
"""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SITE_IMAGES = ROOT / "site" / "images"
SITE_INDEX = ROOT / "site" / "index.html"

# SHA-256 of the six untouched source JPEGs on main (c42ef883).
SOURCE_JPEG_SHA256: dict[str, str] = {
    "mg-agents.jpg": "8bc112ea4f197d2a64f8edb6a5241fc5f24a18b4dfc7a2bdd4b861e547989a7a",
    "mg-hero-desktop.jpg": "aeebbdfd1de436d33f25b6832c0019a840d18102107e8d0da02bb8f08ea40407",
    "mg-hero-mobile.jpg": "88587863de67908d42f43196771ffa47e5c7e559f4d50242ac2bbff10bef239f",
    "mg-how-it-works.jpg": "e67931161f09f1244f33fda12aa3d8ed08518b98796a4cbb77e0373e875d0a1b",
    "mg-open-source.jpg": "cb30d0aa3722ff550ce75c71c990abd58c26990e5844478b07e3b7a4765ac225",
    "mg-per-minute.jpg": "b84a33ff2bd5bbf251901e40b9d8b7b30355b4c1ff93290162381861552f34ef",
}

# Display widths from PR #17. Height is derived; aspect ratio is preserved.
VARIANT_WIDTHS: dict[str, tuple[int, ...]] = {
    "mg-hero-desktop.jpg": (640, 960, 1280, 1792),
    "mg-hero-mobile.jpg": (480, 768, 1008),
    "mg-how-it-works.jpg": (480, 800, 1152),
    "mg-per-minute.jpg": (480, 800, 1120, 1408),
    "mg-agents.jpg": (480, 800, 1120, 1408),
    "mg-open-source.jpg": (480, 800, 1152),
}

VARIANT_FORMATS: tuple[str, ...] = ("avif", "webp")

ALLOWED_ACTIONS: frozenset[str] = frozenset(
    {"c2pa.opened", "c2pa.resized", "c2pa.transcoded"}
)

ALLOWED_FAILURE_CODES: frozenset[str] = frozenset({"signingCredential.untrusted"})

XAI_PARENT_COMMON_NAME = "xAI Grok Imagine"

# Self-signed web-asset cert (Security 18978). The private key is ephemeral and
# deleted after signing; there is no TSA. C2PA then treats certificate expiry as
# Invalid (signingCredential.expired), so the validity window must cover the
# committed copies. One day was too short (QA Preview FAIL on PR #29).
CERT_CN = "MinuteGate Web Assets (Self-Signed)"
CERT_O = "MinuteGate"
CERT_VALIDITY_DAYS = 5 * 365  # 1825 days
MIN_CERT_REMAINING_DAYS = 365


def variant_filename(jpeg_name: str, width: int, fmt: str) -> str:
    stem = jpeg_name.rsplit(".", 1)[0]
    return f"{stem}-{width}.{fmt}"


def expected_variant_names() -> list[str]:
    names: list[str] = []
    for jpeg_name, widths in VARIANT_WIDTHS.items():
        for width in widths:
            for fmt in VARIANT_FORMATS:
                names.append(variant_filename(jpeg_name, width, fmt))
    return names
