"""Shared constants for C2PA-preserving AVIF/WebP web variants (MG-22).

The six Grok Imagine JPEGs in site/images/ are byte-for-byte frozen. Widths
match the responsive srcset used on MinuteGate PR #17 (42 AVIF/WebP copies).
"""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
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
# committed copies. One day was too short (QA Preview FAIL 18990 / Debug 18993).
# CISO approved a 3650-day (10-year) offline self-signed X.509 v3 lifetime.
CERT_CN = "MinuteGate Web Assets (Self-Signed)"
CERT_O = "MinuteGate"
CERT_VALIDITY_DAYS = 3650
MIN_CERT_LIFETIME_DAYS = 365
MIN_CERT_REMAINING_DAYS = 365


def expected_cert_subject() -> str:
    return f"CN={CERT_CN}, O={CERT_O}"


def cert_policy_problems(
    *,
    common_name: str,
    organization: str,
    not_valid_before: datetime,
    not_valid_after: datetime,
    now: datetime | None = None,
    label: str = "signing cert",
) -> list[str]:
    """Fail closed on subject, total lifetime, and remaining validity.

    A 1-day cert fails immediately even while now < not_valid_after.
    """
    now = now or datetime.now(timezone.utc)
    problems: list[str] = []
    if common_name != CERT_CN or organization != CERT_O:
        problems.append(
            f"{label}: subject CN={common_name!r}, O={organization!r} "
            f"!= {expected_cert_subject()}"
        )
    joined = f"{common_name} {organization}"
    if "llc" in joined.lower():
        problems.append(f"{label}: signer subject must not contain LLC ({joined!r})")
    lifetime = not_valid_after - not_valid_before
    if lifetime < timedelta(days=MIN_CERT_LIFETIME_DAYS):
        problems.append(
            f"{label}: cert lifetime {lifetime} is below {MIN_CERT_LIFETIME_DAYS} days"
        )
    remaining = not_valid_after - now
    if remaining < timedelta(days=MIN_CERT_REMAINING_DAYS):
        problems.append(
            f"{label}: signing cert expires {not_valid_after.isoformat()} "
            f"(need at least {MIN_CERT_REMAINING_DAYS} days remaining; have {remaining})"
        )
    return problems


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
