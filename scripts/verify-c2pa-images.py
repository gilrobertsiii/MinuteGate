#!/usr/bin/env python3
"""Read-only CI check for C2PA-preserving AVIF/WebP variants (MG-22).

No signing keys are used. Fails closed unless every served AVIF/WebP copy is
Valid (only signingCredential.untrusted), carries a validated xAI parentOf
ingredient, records exactly {c2pa.opened, c2pa.resized, c2pa.transcoded},
the six source JPEGs match their frozen SHA-256, and the repo has no key files.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

from cryptography import x509
from cryptography.hazmat.primitives import serialization
from cryptography.x509.oid import NameOID

import c2pa
from c2pa_images import (
    ALLOWED_ACTIONS,
    ALLOWED_FAILURE_CODES,
    CERT_CN,
    CERT_O,
    ROOT,
    SITE_IMAGES,
    SITE_INDEX,
    SOURCE_JPEG_SHA256,
    XAI_PARENT_COMMON_NAME,
    cert_policy_problems,
    expected_cert_subject,
    expected_variant_names,
)

SKIP_DIR_NAMES = {
    ".git",
    "node_modules",
    "dist",
    "__pycache__",
    ".venv",
    "venv",
}

KEY_SUFFIXES = {".pem", ".key", ".p12", ".pfx"}
# Full-file PEM private-key scan. The character class keeps this source from
# matching itself. Covers PRIVATE KEY, EC/RSA/DSA/OPENSSH/ENCRYPTED PRIVATE KEY.
PRIVATE_KEY_PEM_RE = re.compile(b"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def html_image_refs(html: str) -> list[str]:
    refs: list[str] = []
    refs.extend(m.group(1) for m in re.finditer(r'\ssrc="(images/[^"]+)"', html))
    for match in re.finditer(r'\ssrcset="([^"]+)"', html):
        for candidate in match.group(1).split(","):
            token = candidate.strip().split()[0]
            if token:
                refs.append(token)
    return refs


def failure_codes(results: dict[str, Any] | None) -> list[str]:
    if not results:
        return []
    active = results.get("activeManifest") or {}
    return [item.get("code", "") for item in (active.get("failure") or [])]


def collect_actions(manifest: dict[str, Any]) -> set[str]:
    actions: set[str] = set()
    for assertion in manifest.get("assertions") or []:
        label = str(assertion.get("label") or "")
        if not label.startswith("c2pa.actions"):
            continue
        data = assertion.get("data") or {}
        for item in data.get("actions") or []:
            name = item.get("action")
            if name:
                actions.add(name)
    return actions


def ingredient_manifest_validated(results: dict[str, Any] | None) -> bool:
    if not results:
        return False
    for delta in results.get("ingredientDeltas") or []:
        success = ((delta.get("validationDeltas") or {}).get("success")) or []
        if any(item.get("code") == "ingredient.manifest.validated" for item in success):
            return True
    return False


def der_sequences(data: bytes) -> Iterable[bytes]:
    i = 0
    n = len(data)
    while i + 2 < n:
        if data[i] != 0x30:
            i += 1
            continue
        tag = data[i + 1]
        if tag < 0x80:
            length = tag
            hdr = 2
        elif tag == 0x81 and i + 3 <= n:
            length = data[i + 2]
            hdr = 3
        elif tag == 0x82 and i + 4 <= n:
            length = int.from_bytes(data[i + 2 : i + 4], "big")
            hdr = 4
        else:
            i += 1
            continue
        end = i + hdr + length
        if end > n or length < 64:
            i += 1
            continue
        yield data[i:end]
        i += 1


def minutegate_certs(path: Path) -> list[x509.Certificate]:
    certs: list[x509.Certificate] = []
    for blob in der_sequences(path.read_bytes()):
        try:
            cert = x509.load_der_x509_certificate(blob)
        except ValueError:
            continue
        subject = cert.subject.rfc4514_string()
        if CERT_O in subject:
            certs.append(cert)
    return certs


def aware_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value


def cert_not_before(cert: x509.Certificate) -> datetime:
    utc = getattr(cert, "not_valid_before_utc", None)
    if isinstance(utc, datetime):
        return utc
    return aware_utc(cert.not_valid_before)


def cert_not_after(cert: x509.Certificate) -> datetime:
    utc = getattr(cert, "not_valid_after_utc", None)
    if isinstance(utc, datetime):
        return utc
    return aware_utc(cert.not_valid_after)


def cert_der_fingerprint(cert: x509.Certificate) -> str:
    return hashlib.sha256(cert.public_bytes(serialization.Encoding.DER)).hexdigest()


def cert_cn_o(cert: x509.Certificate) -> tuple[str, str]:
    cn_attrs = cert.subject.get_attributes_for_oid(NameOID.COMMON_NAME)
    o_attrs = cert.subject.get_attributes_for_oid(NameOID.ORGANIZATION_NAME)
    cn = str(cn_attrs[0].value) if cn_attrs else ""
    org = str(o_attrs[0].value) if o_attrs else ""
    return cn, org


def check_signing_certs(
    path: Path, rel: Path
) -> tuple[list[str], list[dict[str, Any]]]:
    problems: list[str] = []
    extracted: list[dict[str, Any]] = []
    certs = minutegate_certs(path)
    if not certs:
        return [f"{rel}: no MinuteGate signing certificate found in the file"], []
    now = datetime.now(timezone.utc)
    unique: dict[str, dict[str, Any]] = {}
    for cert in certs:
        fingerprint = cert_der_fingerprint(cert)
        if fingerprint in unique:
            continue
        cn, org = cert_cn_o(cert)
        not_before = cert_not_before(cert)
        not_after = cert_not_after(cert)
        unique[fingerprint] = {
            "fingerprint": fingerprint,
            "not_valid_before": not_before,
            "not_valid_after": not_after,
            "common_name": cn,
            "organization": org,
        }
        problems.extend(
            cert_policy_problems(
                common_name=cn,
                organization=org,
                not_valid_before=not_before,
                not_valid_after=not_after,
                now=now,
                label=str(rel),
            )
        )
    if len(unique) != 1:
        problems.append(
            f"{rel}: multiple MinuteGate cert fingerprints {sorted(unique)}"
        )
    return problems, list(unique.values())


def parent_ingredients(manifest: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        item
        for item in (manifest.get("ingredients") or [])
        if item.get("relationship") == "parentOf"
    ]


def walk_repo_files(root: Path) -> Iterable[Path]:
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = [name for name in dirnames if name not in SKIP_DIR_NAMES]
        for name in filenames:
            yield Path(dirpath) / name


def check_no_keys() -> list[str]:
    problems: list[str] = []
    for path in walk_repo_files(ROOT):
        if path.suffix.lower() in KEY_SUFFIXES:
            problems.append(f"forbidden key/cert filename: {path.relative_to(ROOT)}")
            continue
        try:
            sample = path.read_bytes()
        except OSError:
            continue
        if PRIVATE_KEY_PEM_RE.search(sample):
            problems.append(f"private key material in {path.relative_to(ROOT)}")
    return problems


def check_source_jpegs() -> list[str]:
    problems: list[str] = []
    for name, expected in SOURCE_JPEG_SHA256.items():
        path = SITE_IMAGES / name
        if not path.is_file():
            problems.append(f"missing source JPEG {name}")
            continue
        actual = sha256_file(path)
        if actual != expected:
            problems.append(
                f"{name} SHA-256 mismatch: expected {expected}, got {actual}"
            )
    return problems


def check_c2pa_file(
    path: Path, *, require_derived_actions: bool
) -> tuple[list[str], list[dict[str, Any]]]:
    problems: list[str] = []
    extracted: list[dict[str, Any]] = []
    rel = path.relative_to(ROOT)
    try:
        reader = c2pa.Reader(str(path))
    except Exception as exc:  # noqa: BLE001 — surface SDK parse errors
        return [f"{rel}: c2pa reader failed: {exc}"], []

    with reader:
        state = reader.get_validation_state()
        if state != "Valid":
            problems.append(f"{rel}: validation_state is {state!r}, expected Valid")
        results = reader.get_validation_results() or {}
        codes = [code for code in failure_codes(results) if code]
        extra = [code for code in codes if code not in ALLOWED_FAILURE_CODES]
        if extra:
            problems.append(f"{rel}: unexpected validation failures {extra}")
        if "signingCredential.untrusted" not in codes and require_derived_actions:
            problems.append(f"{rel}: missing allowed failure signingCredential.untrusted")

        store = json.loads(reader.json())
        status_codes = {
            item.get("code") for item in (store.get("validation_status") or [])
        }
        extra_status = [
            code for code in status_codes if code and code not in ALLOWED_FAILURE_CODES
        ]
        if extra_status:
            problems.append(f"{rel}: unexpected validation_status {sorted(extra_status)}")

        active = reader.get_active_manifest()
        if not active:
            problems.append(f"{rel}: no active manifest")
            return problems, extracted

        if require_derived_actions:
            actions = collect_actions(active)
            if actions != set(ALLOWED_ACTIONS):
                problems.append(
                    f"{rel}: actions {sorted(actions)} != {sorted(ALLOWED_ACTIONS)}"
                )
            sig = active.get("signature_info") or {}
            common_name = str(sig.get("common_name") or "")
            issuer = str(sig.get("issuer") or "")
            if common_name != CERT_CN or issuer != CERT_O:
                problems.append(
                    f"{rel}: signer subject CN={common_name!r}, O={issuer!r} "
                    f"!= {expected_cert_subject()}"
                )
            if re.search(r"llc", f"{common_name} {issuer}", re.IGNORECASE):
                problems.append(
                    f"{rel}: signer subject must not contain LLC "
                    f"(CN={common_name!r}, O={issuer!r})"
                )

            cert_problems, extracted = check_signing_certs(path, rel)
            problems.extend(cert_problems)

            if not ingredient_manifest_validated(results):
                problems.append(f"{rel}: missing ingredient.manifest.validated on parent")

            parents = parent_ingredients(active)
            if len(parents) != 1:
                problems.append(f"{rel}: expected one parentOf ingredient, got {len(parents)}")
            else:
                parent = parents[0]
                parent_label = parent.get("active_manifest")
                if not parent_label:
                    problems.append(f"{rel}: parentOf ingredient has no active_manifest")
                else:
                    parent_manifest = (store.get("manifests") or {}).get(parent_label)
                    if not parent_manifest:
                        problems.append(
                            f"{rel}: xAI parent manifest {parent_label} missing from store"
                        )
                    else:
                        parent_sig = parent_manifest.get("signature_info") or {}
                        if parent_sig.get("common_name") != XAI_PARENT_COMMON_NAME:
                            problems.append(
                                f"{rel}: parent common_name is "
                                f"{parent_sig.get('common_name')!r}, expected {XAI_PARENT_COMMON_NAME!r}"
                            )

            for delta in results.get("ingredientDeltas") or []:
                delta_fail = ((delta.get("validationDeltas") or {}).get("failure")) or []
                extra_delta = [
                    item.get("code")
                    for item in delta_fail
                    if item.get("code") not in ALLOWED_FAILURE_CODES
                ]
                if extra_delta:
                    problems.append(f"{rel}: ingredient delta failures {extra_delta}")

    return problems, extracted


def main() -> int:
    problems: list[str] = []
    problems.extend(check_no_keys())
    problems.extend(check_source_jpegs())

    expected = expected_variant_names()
    if len(expected) != 42:
        problems.append(f"internal error: expected 42 variants, catalog has {len(expected)}")

    html = SITE_INDEX.read_text(encoding="utf8")
    captions = len(re.findall(r"AI concept · Created with Grok", html))
    if captions != 5:
        problems.append(f"index.html has {captions} Grok captions, expected 5")
    if "Concept illustrations created with Grok." not in html:
        problems.append("index.html footer is missing the Grok credit line")

    refs = html_image_refs(html)
    if not refs:
        problems.append("index.html references no images")

    on_disk_variants = sorted(
        path.name
        for path in SITE_IMAGES.iterdir()
        if path.is_file() and path.suffix.lower() in {".avif", ".webp"}
    )
    missing = sorted(set(expected) - set(on_disk_variants))
    extra = sorted(set(on_disk_variants) - set(expected))
    if missing:
        problems.append(f"missing AVIF/WebP variants: {missing}")
    if extra:
        problems.append(f"unexpected AVIF/WebP files: {extra}")

    checked: set[Path] = set()
    passed = 0
    extracted_certs: list[dict[str, Any]] = []

    for name in expected:
        path = SITE_IMAGES / name
        if not path.is_file():
            continue
        file_problems, file_certs = check_c2pa_file(path, require_derived_actions=True)
        checked.add(path)
        extracted_certs.extend(file_certs)
        if file_problems:
            problems.extend(file_problems)
        else:
            passed += 1
            print(f"PASS  {name}")

    for ref in refs:
        path = (SITE_INDEX.parent / ref).resolve()
        if path in checked or not path.is_file():
            if not path.is_file():
                problems.append(f"index.html references missing file {ref}")
            continue
        derived = path.suffix.lower() in {".avif", ".webp"}
        jpeg = path.suffix.lower() in {".jpg", ".jpeg"}
        if not (derived or jpeg):
            continue
        file_problems, file_certs = check_c2pa_file(path, require_derived_actions=derived)
        checked.add(path)
        extracted_certs.extend(file_certs)
        if file_problems:
            problems.extend(file_problems)
        else:
            if derived:
                passed += 1
            print(f"PASS  {path.relative_to(ROOT)} (index.html)")

    fingerprints = {item["fingerprint"] for item in extracted_certs}
    if len(extracted_certs) != 42:
        problems.append(
            f"extracted MinuteGate signing certs from {len(extracted_certs)}/42 variants"
        )
    if fingerprints and len(fingerprints) != 1:
        problems.append(
            f"variants signed by {len(fingerprints)} distinct certs: {sorted(fingerprints)}"
        )

    print()
    if extracted_certs:
        sample = extracted_certs[0]
        remaining = sample["not_valid_after"] - datetime.now(timezone.utc)
        print(f"signing cert SHA-256 (DER) {sample['fingerprint']}")
        print(f"not_valid_before {sample['not_valid_before'].isoformat()}")
        print(f"not_valid_after {sample['not_valid_after'].isoformat()}")
        print(f"remaining validity days {remaining.days}")
        print(f"subject {expected_cert_subject()}")
    print(f"source JPEGs checked: {len(SOURCE_JPEG_SHA256)}")
    print(f"AVIF/WebP variants: {len(on_disk_variants)} on disk, {passed} C2PA PASS")
    if problems:
        print(f"FAIL  {len(problems)} check(s):")
        for item in problems:
            print(f"  - {item}")
        return 1
    print("PASS  all C2PA image checks")
    return 0


if __name__ == "__main__":
    sys.exit(main())
