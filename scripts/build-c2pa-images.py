#!/usr/bin/env python3
"""Encode C2PA-signed AVIF/WebP copies of the six Grok Imagine JPEGs.

The JPEGs in site/images/ are never opened for write. Each copy is resized
with no cropping, transcoded, and signed with a C2PA manifest that records
c2pa.opened (parentOf the original JPEG), c2pa.resized, and c2pa.transcoded.

Signing material is read only from --key/--cert, C2PA_PRIVATE_KEY /
C2PA_SIGN_CERT, or an ephemeral /tmp directory. Paths inside this repository
are refused. Ephemeral keys are shredded and deleted before exit.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import stat
import sys
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from PIL import Image, features

import c2pa
from c2pa_images import (
    CERT_CN,
    CERT_O,
    CERT_VALIDITY_DAYS,
    MIN_CERT_REMAINING_DAYS,
    ROOT,
    SITE_IMAGES,
    SOURCE_JPEG_SHA256,
    VARIANT_FORMATS,
    VARIANT_WIDTHS,
    expected_variant_names,
    variant_filename,
)

CLAIM_GENERATOR = {"name": "minutegate-web-assets", "version": "0.1.0"}

AVIF_QUALITY = 50
WEBP_QUALITY = 80


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def require_untouched_jpegs() -> None:
    for name, expected in SOURCE_JPEG_SHA256.items():
        path = SITE_IMAGES / name
        if not path.is_file():
            raise SystemExit(f"missing source JPEG: {path}")
        actual = sha256_file(path)
        if actual != expected:
            raise SystemExit(
                f"source JPEG was modified (refusing to run): {name}\n"
                f"  expected {expected}\n"
                f"  actual   {actual}"
            )


def resolve_outside_repo(path: Path, label: str) -> Path:
    resolved = path.expanduser().resolve()
    repo = ROOT.resolve()
    try:
        resolved.relative_to(repo)
    except ValueError:
        return resolved
    raise SystemExit(
        f"{label} {resolved} is inside the repository. "
        "Pass a path under /tmp (or another outside-repo location)."
    )


def target_size(orig_w: int, orig_h: int, new_w: int) -> tuple[int, int]:
    if new_w <= 0 or orig_w <= 0 or orig_h <= 0:
        raise SystemExit(f"invalid dimensions {orig_w}x{orig_h} -> width {new_w}")
    new_h = (orig_h * new_w + orig_w // 2) // orig_w
    return new_w, max(new_h, 1)


def shred_file(path: Path) -> None:
    if not path.is_file():
        return
    size = path.stat().st_size
    with path.open("wb") as handle:
        handle.write(b"\0" * size)
        handle.flush()
        os.fsync(handle.fileno())
    path.unlink()


def cert_der_fingerprint(cert: x509.Certificate) -> str:
    return hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()


def print_signing_cert(cert: x509.Certificate) -> str:
    fingerprint = cert_der_fingerprint(cert)
    print(f"signing cert SHA-256 (DER) {fingerprint}")
    print(f"not_valid_before {cert.not_valid_before_utc.isoformat()}")
    print(f"not_valid_after {cert.not_valid_after_utc.isoformat()}")
    return fingerprint


def generate_ephemeral_cert(
    directory: Path, validity_days: int
) -> tuple[Path, Path, x509.Certificate]:
    directory.mkdir(parents=True, exist_ok=True)
    os.chmod(directory, stat.S_IRWXU)
    key_path = directory / "signing.key"
    cert_path = directory / "signing.pem"

    key = ec.generate_private_key(ec.SECP256R1())
    subject = x509.Name(
        [
            x509.NameAttribute(NameOID.COMMON_NAME, CERT_CN),
            x509.NameAttribute(NameOID.ORGANIZATION_NAME, CERT_O),
        ]
    )
    now = datetime.now(timezone.utc)
    not_valid_before = now - timedelta(minutes=1)
    not_valid_after = now + timedelta(days=validity_days)
    ski = x509.SubjectKeyIdentifier.from_public_key(key.public_key())
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(not_valid_before)
        .not_valid_after(not_valid_after)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.EMAIL_PROTECTION]),
            critical=False,
        )
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(ski, critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ski),
            critical=False,
        )
        .sign(key, hashes.SHA256())
    )

    key_bytes = key.private_bytes(
        serialization.Encoding.PEM,
        serialization.PrivateFormat.PKCS8,
        serialization.NoEncryption(),
    )
    cert_bytes = cert.public_bytes(serialization.Encoding.PEM)
    key_path.write_bytes(key_bytes)
    os.chmod(key_path, stat.S_IRUSR | stat.S_IWUSR)
    cert_path.write_bytes(cert_bytes)
    os.chmod(cert_path, stat.S_IRUSR | stat.S_IWUSR)

    return key_path, cert_path, cert


def make_signer(cert_path: Path, key_path: Path) -> c2pa.Signer:
    return c2pa.Signer.from_info(
        c2pa.C2paSignerInfo(
            alg=c2pa.C2paSigningAlg.ES256,
            sign_cert=cert_path.read_bytes(),
            private_key=key_path.read_bytes(),
            ta_url=None,
        )
    )


def encode_variant(image: Image.Image, width: int, fmt: str, dest: Path) -> None:
    orig_w, orig_h = image.size
    new_w, new_h = target_size(orig_w, orig_h, width)
    resized = image.resize((new_w, new_h), Image.Resampling.LANCZOS)
    if fmt == "avif":
        resized.save(dest, format="AVIF", quality=AVIF_QUALITY)
        return
    if fmt == "webp":
        resized.save(dest, format="WEBP", quality=WEBP_QUALITY, method=6)
        return
    raise SystemExit(f"unsupported format {fmt}")


def sign_variant(
    *,
    jpeg_path: Path,
    unsigned_path: Path,
    dest_path: Path,
    signer: c2pa.Signer,
    context: c2pa.Context,
) -> None:
    manifest = {
        "claim_generator_info": [CLAIM_GENERATOR],
        "title": dest_path.name,
    }
    if dest_path.exists():
        dest_path.unlink()
    with c2pa.Builder(manifest, context) as builder:
        builder.set_intent(c2pa.C2paBuilderIntent.EDIT)
        with jpeg_path.open("rb") as parent:
            builder.add_ingredient(
                {"title": jpeg_path.name, "relationship": "parentOf"},
                "image/jpeg",
                parent,
            )
        builder.add_action({"action": "c2pa.resized"})
        builder.add_action({"action": "c2pa.transcoded"})
        builder.sign_file(str(unsigned_path), str(dest_path), signer)


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--key",
        default=os.environ.get("C2PA_PRIVATE_KEY"),
        help="Path to the ECDSA P-256 private key PEM (or C2PA_PRIVATE_KEY).",
    )
    parser.add_argument(
        "--cert",
        default=os.environ.get("C2PA_SIGN_CERT"),
        help="Path to the matching certificate PEM (or C2PA_SIGN_CERT).",
    )
    parser.add_argument(
        "--ephemeral",
        action="store_true",
        help="Generate a self-signed cert+key in /tmp, sign, then delete them.",
    )
    parser.add_argument(
        "--cert-days",
        type=int,
        default=CERT_VALIDITY_DAYS,
        help=(
            f"Ephemeral certificate validity in days (default {CERT_VALIDITY_DAYS}). "
            f"Must be at least {MIN_CERT_REMAINING_DAYS}."
        ),
    )
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    if not features.check("avif") or not features.check("webp"):
        raise SystemExit("Pillow must be built with AVIF and WebP support")

    require_untouched_jpegs()

    ephemeral_dir: Path | None = None
    if args.ephemeral:
        if args.cert_days < MIN_CERT_REMAINING_DAYS:
            raise SystemExit(
                f"--cert-days {args.cert_days} is below the CI floor of "
                f"{MIN_CERT_REMAINING_DAYS} remaining days"
            )
        ephemeral_dir = Path(tempfile.mkdtemp(prefix="minutegate-c2pa-", dir="/tmp"))
        key_path, cert_path, signing_cert = generate_ephemeral_cert(
            ephemeral_dir, args.cert_days
        )
        print(f"ephemeral cert dir {ephemeral_dir} (0700)")
        print_signing_cert(signing_cert)
    else:
        if not args.key or not args.cert:
            raise SystemExit("pass --ephemeral, or both --key and --cert (or C2PA_PRIVATE_KEY / C2PA_SIGN_CERT)")
        key_path = resolve_outside_repo(Path(args.key), "private key")
        cert_path = resolve_outside_repo(Path(args.cert), "certificate")
        if not key_path.is_file() or not cert_path.is_file():
            raise SystemExit("key and cert paths must exist")
        signing_cert = x509.load_pem_x509_certificate(cert_path.read_bytes())
        print_signing_cert(signing_cert)

    work_dir = Path(tempfile.mkdtemp(prefix="minutegate-c2pa-work-", dir="/tmp"))
    context = c2pa.Context.from_dict({"builder": {"thumbnail": {"enabled": False}}})
    written: list[Path] = []
    try:
        signer = make_signer(cert_path, key_path)
        try:
            for jpeg_name, widths in VARIANT_WIDTHS.items():
                jpeg_path = SITE_IMAGES / jpeg_name
                with Image.open(jpeg_path) as src:
                    image = src.convert("RGB")
                for width in widths:
                    for fmt in VARIANT_FORMATS:
                        name = variant_filename(jpeg_name, width, fmt)
                        dest = SITE_IMAGES / name
                        unsigned = work_dir / name
                        encode_variant(image, width, fmt, unsigned)
                        sign_variant(
                            jpeg_path=jpeg_path,
                            unsigned_path=unsigned,
                            dest_path=dest,
                            signer=signer,
                            context=context,
                        )
                        unsigned.unlink(missing_ok=True)
                        written.append(dest)
                        print(f"signed {name} ({dest.stat().st_size} bytes)")
        finally:
            close = getattr(signer, "close", None)
            if callable(close):
                close()
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)
        if ephemeral_dir is not None:
            shred_file(ephemeral_dir / "signing.key")
            shred_file(ephemeral_dir / "signing.pem")
            shutil.rmtree(ephemeral_dir, ignore_errors=True)
            print("deleted ephemeral /tmp key and cert directory")

    expected = set(expected_variant_names())
    actual = {path.name for path in written}
    if actual != expected:
        raise SystemExit(f"wrote unexpected variant set: {sorted(actual ^ expected)}")

    require_untouched_jpegs()
    print(f"wrote {len(written)} signed AVIF/WebP files; source JPEGs unchanged")
    return 0


if __name__ == "__main__":
    sys.exit(main())
