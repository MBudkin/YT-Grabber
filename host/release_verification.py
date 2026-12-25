"""Verify exactly the bytes the publisher signed before running an update."""
import base64
import hashlib
import json
import re
import shutil
from pathlib import PureWindowsPath

# Public part of Windows CNG key YT-Grabber-Release-v1. Never take it from an update.
MODULUS = (
    "4o0RDQLDOKRseKQYGJ4FmbkP+z4PAndJdWt6mPLKXd+vCQisUK8M02MtAKkM6vzu"
    "5dCXe0p/iZJV/sYg+6jIuv6U35E8+vUBiWE9gUEnzkeZ0LUUvoZn6NwoBiUtFfMi"
    "ui0RH3fUd97J4QslXcWEAUmr6vkh/AJctInrVQ2GjHeN8WfAg0Bn4tU+WTB+L4LV"
    "p+FyTVhal3KSdKxpzOPJRI27uBDAGYqwcw5BKxZdNWpXbeQthrzqGWoiecH2xn60"
    "vU7GjVoEvWBJVKE85Blbw55NyybB9Mk01CxTsqlVm/Yk2Hqb6dK24zFt5v5MWWDs"
    "NhO8U1WIlvaF56+Ugj1hzlILovCi80QcKGRKSDccamn5inp/zn0K6Ca+X6VjJAFL"
    "PY4oVGBHBgSCCw9Jq7cnrhpXvUyeDNakG+dr0imkppMsLcEiN0BodJdVUoz2UXVo"
    "jTknrM2GmO1j0DI4EGFPHVD8Z2I9JE6ujIoj2Uk91ApioMGyj5TQD3ST71JWgJlF"
)


def verify_signature(payload, signature):
    from cryptography.exceptions import InvalidSignature
    from cryptography.hazmat.primitives import hashes
    from cryptography.hazmat.primitives.asymmetric import padding, rsa

    key = rsa.RSAPublicNumbers(65537, int.from_bytes(base64.b64decode(MODULUS), "big")).public_key()
    pss = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32)
    try:
        key.verify(signature, payload, pss, hashes.SHA256())
    except InvalidSignature as error:
        raise ValueError("Invalid release signature") from error


def extract_release(archive, target, version):
    """Only materialize signed files. Ignore directory entries, never follow links."""
    root = "YT-Grabber/"
    records = {}
    seen = set()
    for member in archive.infolist():
        if member.is_dir():
            continue
        name = member.filename.removeprefix(root)
        path = PureWindowsPath(name)
        if (not member.filename.startswith(root) or name.casefold() in seen or
                path.anchor or ":" in name or path.as_posix() != name or
                any(part == ".." or part.endswith((" ", ".")) for part in path.parts)):
            raise ValueError("Invalid release path")
        seen.add(name.casefold())
        records[name] = member
    manifest = records.pop("release.json", None)
    signature = records.pop("release.sig", None)
    if not manifest or not signature or manifest.file_size > 2**20 or signature.file_size != 384:
        raise ValueError("Missing or invalid release signature")
    raw = archive.read(manifest)
    sig = archive.read(signature)
    verify_signature(raw, sig)
    release = json.loads(raw)
    files = release.get("files")
    if (release.get("version") != version or not isinstance(files, dict) or
            files.keys() != records.keys()):
        raise ValueError("Incorrect release contents or version")
    package = target / "YT-Grabber"
    package.mkdir(parents=True)
    (package / "release.json").write_bytes(raw)
    (package / "release.sig").write_bytes(sig)
    for name, digest in files.items():
        out = (package / name).resolve()
        if not out.is_relative_to(package) or not re.fullmatch("[0-9a-f]{64}", digest):
            raise ValueError("Invalid release file")
        out.parent.mkdir(parents=True, exist_ok=True)
        with archive.open(records[name]) as src, out.open("xb") as dst:
            shutil.copyfileobj(src, dst, 1024 * 1024)
        with out.open("rb") as src:
            if hashlib.file_digest(src, "sha256").hexdigest() != digest:
                raise ValueError("Incorrect release file checksum")
    return package
