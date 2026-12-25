"""Verify and install the signed payload into a disposable Windows profile, without HKCU."""
import json
import os
from pathlib import Path
import statistics
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "host"))
from release_verification import extract_release


def request(proc, command, **fields):
    payload = json.dumps(dict(id="test", cmd=command, **fields)).encode()
    proc.stdin.write(struct.pack("<I", len(payload)) + payload)
    proc.stdin.flush()
    length, = struct.unpack("<I", proc.stdout.read(4))
    assert 0 < length <= 1024 * 1024
    result = json.loads(proc.stdout.read(length))
    assert result["id"] == "test" and result["type"] != "error", result
    return result


def smoke(tmp, path):
    with zipfile.ZipFile(path) as archive:
        version = archive.read("YT-Grabber/VERSION.txt").decode("ascii")
        package = extract_release(archive, tmp, version)
    profile = tmp / "profile"
    installed = profile / "YT Grabber"
    env = dict(os.environ, LOCALAPPDATA=str(profile), YTG_TEST_PACKAGE=str(package))
    # Use the verified setup functions. Replace the registry writer and redirect all
    # destinations to this test profile before calling the deployment code.
    script = r"""
    $ErrorActionPreference = 'Stop'
    $pkg = $env:YTG_TEST_PACKAGE
    . "$pkg\setup\common.ps1"
    . "$pkg\setup\deployment.ps1"
    $local = $env:LOCALAPPDATA
    if ($local -ne (Join-Path (Split-Path $pkg) 'profile')) { throw 'Unexpected test profile' }
    $installDir = Join-Path $local 'YT Grabber'
    $manifest = Join-Path $installDir "$hostName.json"
    function Register-NativeHosts($changes) { if (!(Test-Path -LiteralPath $manifest)) { throw 'No manifest' } }
    function Undo-Registration($change) { throw 'Unexpected registration' }
    $v = Install-Release $pkg '' ([Diagnostics.Stopwatch]::StartNew())
    if ($v.ToString() -ne [IO.File]::ReadAllText("$pkg\VERSION.txt")) { throw 'Wrong version' }
    """
    subprocess.run(["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
                    "-Command", script], env=env, check=True, timeout=240, creationflags=subprocess.CREATE_NO_WINDOW)
    manifest = json.loads((installed / "com.ytgrabber.host.json").read_text(encoding="utf-8-sig"))
    assert Path(manifest["path"]) == installed / "ytdl_host.exe"
    (installed / "config.json").write_text("{", encoding="utf-8")
    with subprocess.Popen([manifest["path"]], env=env, cwd=installed, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          creationflags=subprocess.CREATE_NO_WINDOW) as proc:
        try:
            assert request(proc, "get_config")["configWarning"]
            times = []
            for _ in range(5):
                start = time.perf_counter()
                ping = request(proc, "ping", fast=True)
                times.append((time.perf_counter() - start) * 1000)
                assert ping["hostVersion"] == version and ping["ffmpeg"] and not ping["ytdlpVersion"]
            assert request(proc, "set_config", config=dict(maxConcurrent=1))["config"]["maxConcurrent"] == 1
            start = time.perf_counter()
            full = request(proc, "ping")
            full_ms = (time.perf_counter() - start) * 1000
            assert full["ytdlpVersion"] and request(proc, "ping")["ytdlpVersion"] == full["ytdlpVersion"]
            assert request(proc, "ping", attempt="test1234")["update"] is None
            print(f"Installer and native messaging OK. Host {version}, yt-dlp {full['ytdlpVersion']}. "
                  f"Fast ping median {statistics.median(times):.2f} ms, initial full ping {full_ms:.0f} ms.")
        finally:
            proc.stdin.close()
            assert proc.wait(timeout=20) == 0


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="ytg-release-") as directory:
        smoke(Path(directory).resolve(), ROOT / "dist/YT-Grabber.zip")
