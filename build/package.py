"""Build release metadata and check the archive with the same verifier as the helper."""
import hashlib
import json
from pathlib import Path
import sys
import tempfile
from zipfile import ZipFile, ZIP_DEFLATED

HOST = Path(__file__).resolve().parents[1] / "host"
sys.path.insert(0, str(HOST))
from release_verification import extract_release


def plugins(output):
    root = HOST / "yt-dlp-plugins" / "ytgrabber"
    with ZipFile(output, "w", ZIP_DEFLATED) as archive:
        for path in sorted(root.rglob("*.py")):
            archive.write(path, path.relative_to(root))


def manifest(package):
    version = (package / "VERSION.txt").read_text(encoding="ascii")
    files = {}
    for path in sorted(package.rglob("*")):
        name = path.relative_to(package).as_posix()
        if not path.is_file() or name in ("release.json", "release.sig"):
            continue
        with path.open("rb") as src:
            files[name] = hashlib.file_digest(src, "sha256").hexdigest()
    (package / "release.json").write_text(json.dumps(dict(version=version, files=files),
                                                     ensure_ascii=False, sort_keys=True), encoding="utf-8")


def verify(path):
    with ZipFile(path) as archive, tempfile.TemporaryDirectory() as tmp:
        version = archive.read("YT-Grabber/VERSION.txt").decode("ascii")
        package = extract_release(archive, Path(tmp).resolve(), version)
        if json.loads((package / "app/extension/manifest.json").read_text(encoding="utf-8"))["version"] != version:
            raise ValueError("Mismatched extension version")
        print(f"Verified signature and files for YT Grabber {version}")


if __name__ == "__main__":
    {"plugins": plugins, "manifest": manifest, "verify": verify}[sys.argv[1]](Path(sys.argv[2]))
