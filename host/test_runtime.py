"""Offline tests for the Windows helper, isolated from the installed profile."""
import base64
import hashlib
import io
import json
import logging
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from zipfile import ZipFile

import release_verification as release
import ytdl_host as host


class HelperTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = root = Path(tmp.name)
        self.exe = root / "yt-dlp.exe"
        self.exe.touch()
        self.start_patch(patch.multiple(host, DATA=root, CONFIG=root / "config.json",
                                        CONFIG_WARNING=False, OUTPUTS=root / "outputs.sqlite3",
                                        UPDATE_STATUS_DIR=root / "update-status", DEFAULT_EXE=self.exe,
                                        VERSION_CACHE={}, logger=logging.Logger("test", logging.CRITICAL)))
        self.send = self.start_patch(patch.object(host, "send"))
        self.capture = self.start_patch(patch.object(host, "capture", return_value="1.0"))

    def start_patch(self, context):
        self.addCleanup(context.stop)
        return context.start()

    def request(self, cmd, **fields):
        self.send.reset_mock()
        host.handle(dict(id="test", lang="en", cmd=cmd, **fields))
        self.send.assert_called_once()
        return self.send.call_args.kwargs

    def test_config_recovery(self):
        for invalid in ("{", "[]", '{"maxConcurrent":0}', '{"defaultDir":"relative"}'):
            host.CONFIG.write_text(invalid, encoding="utf-8")
            reply = self.request("get_config")
            self.assertTrue(reply["configWarning"])
            self.assertEqual(reply["config"]["maxConcurrent"], 2)
            self.assertIn(invalid, [f.read_text() for f in self.root.glob("config.invalid-*.json")])
            saved = self.request("set_config", config=dict(defaultDir=""))
            self.assertFalse(saved["configWarning"])
            self.assertEqual(Path(saved["config"]["defaultDir"]), Path.home() / "Downloads/YT Grabber")
        self.assertEqual(self.request("set_config", config=dict(defaultDir="relative"))["type"], "error")

    def test_fast_ping_and_cache(self):
        self.assertEqual(self.request("ping", fast=True)["type"], "pong")
        self.capture.assert_not_called()
        for _ in range(2):
            self.assertEqual(self.request("ping")["ytdlpVersion"], "1.0")
        self.capture.assert_called_once()
        self.exe.write_bytes(b"new")
        self.request("ping")
        self.request("ping", refresh=True)
        self.assertEqual(self.capture.call_count, 3)

    def test_update_status_is_independent_of_tools(self):
        host.UPDATE_STATUS_DIR.mkdir()
        (host.UPDATE_STATUS_DIR / "abcd1234.json").write_text('{"status":"ok"}')
        with patch.object(host, "ytdlp_executable", side_effect=ValueError("broken")):
            self.assertEqual(self.request("ping", attempt="abcd1234")["update"]["status"], "ok")
        self.capture.assert_not_called()

    def test_browser_is_opt_in_for_metadata(self):
        self.capture.return_value = "{}"
        url = "https://www.youtube.com/watch?v=fixture1234"
        self.request("info", url=url)
        self.assertNotIn("--cookies-from-browser", self.capture.call_args.args[0])
        self.request("info", url=url, cookiesFromBrowser="firefox")
        args = self.capture.call_args.args[0]
        self.assertEqual(args[args.index("--cookies-from-browser") + 1], "firefox")
        for invalid in (dict(url=url, cookiesFromBrowser="unknown"),
                        dict(url="https://example.org/", cookiesFromBrowser="chrome")):
            self.assertEqual(self.request("info", **invalid)["type"], "error")
        self.assertEqual(self.capture.call_count, 2)

    def test_playback_requires_known_unchanged_media(self):
        media = self.root / "sample.mp4"
        other = self.root / "sample.txt"
        for file in media, other:
            file.touch()
        with patch.object(host.os, "startfile") as start:
            self.assertEqual(self.request("open_file", path=str(media))["type"], "error")
            host.register_results([media, other])
            self.assertEqual(self.request("open_file", path=str(media))["type"], "ok")
            self.assertEqual(self.request("open_file", path=str(other))["type"], "error")
            media.write_bytes(b"replaced")
            self.assertEqual(self.request("open_file", path=str(media))["type"], "error")
            start.assert_called_once_with(media)

    def test_diagnostics(self):
        raw = "ERROR: https://example.org/clip?v=private\n" + r"C:\Users\private\Downloads\file.mp4"
        raw += "\nCookie: private\nAuthorization: private"
        self.assertNotIn("private", host.diagnostic(raw))
        self.assertIn("ERROR", host.diagnostic(raw))


class SignedUpdateTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from cryptography.hazmat.primitives.asymmetric import padding, rsa
        from cryptography.hazmat.primitives import hashes
        key = rsa.generate_private_key(public_exponent=65537, key_size=3072)
        cls.modulus = base64.b64encode(key.public_key().public_numbers().n.to_bytes(384, "big")).decode()
        content = b"fixture"
        name = "setup/update.ps1"
        raw = json.dumps(dict(version="1.1.4", files={name: hashlib.sha256(content).hexdigest()})).encode()
        pss = padding.PSS(mgf=padding.MGF1(hashes.SHA256()), salt_length=32)
        cls.files = {"release.json": raw, "release.sig": key.sign(raw, pss, hashes.SHA256()), name: content}

    def extract(self, files, version="1.1.4"):
        buf = io.BytesIO()
        with ZipFile(buf, "w") as archive:
            for name, value in files.items():
                archive.writestr("YT-Grabber/" + name, value)
        with ZipFile(buf) as archive, tempfile.TemporaryDirectory() as tmp:
            package = release.extract_release(archive, Path(tmp).resolve(), version)
            self.assertEqual((package / "setup/update.ps1").read_bytes(), b"fixture")

    def test_requires_matching_publisher_version_and_contents(self):
        with self.assertRaises(ValueError):
            self.extract(self.files)
        with patch.object(release, "MODULUS", self.modulus):
            self.extract(self.files)
            with self.assertRaises(ValueError):
                self.extract(self.files, "1.1.5")
            for field in self.files:
                with self.subTest(field=field), self.assertRaises(ValueError):
                    self.extract({**self.files, field: b"changed"})
                with self.subTest(missing=field), self.assertRaises(ValueError):
                    self.extract({k: v for k, v in self.files.items() if k != field})
            with self.assertRaises(ValueError):
                self.extract({**self.files, "extra": b"unexpected"})
