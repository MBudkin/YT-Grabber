"""Offline Windows integration test using the installed yt-dlp and FFmpeg."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import ytdl_host as host


class DownloadVariantsTest(unittest.TestCase):
    def setUp(self):
        self.tools = Path(os.environ.get("YTG_TEST_BIN") or Path(os.environ["LOCALAPPDATA"]) / "YT Grabber" / "bin")
        self.config = {"ytdlpPath": str(os.environ.get("YTG_TEST_YTDLP") or self.tools / "yt-dlp.exe"),
                       "ffmpegPath": str(self.tools / "ffmpeg")}
        self.probe = self.tools / "ffmpeg/ffprobe.exe"

    def test_mp4_and_webm_selection(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            formats = [
                dict(format_id="137", height=1080, vcodec="avc1.4200", acodec="none", ext="mp4"),
                dict(format_id="401", height=2160, vcodec="av01.09", acodec="none", ext="mp4"),
                dict(format_id="248", height=1080, vcodec="vp9", acodec="none", ext="webm"),
                dict(format_id="140", vcodec="none", acodec="mp4a.40.2", ext="m4a", abr=320),
                dict(format_id="251", vcodec="none", acodec="opus", ext="webm", abr=128),
            ]
            for fmt in formats:
                fmt["url"] = (root / fmt["format_id"]).as_uri()
            fixture = root / "info.json"
            fixture.write_text(json.dumps(dict(id="fixture", title="Clip", extractor="generic",
                                                extractor_key="Generic", webpage_url=fixture.as_uri(),
                                                formats=formats)))
            selectors = []
            for opts in ({}, {"container": "webm"}, {"container": "webm", "quality": 1080},
                         {"container": "webm", "formatId": "248+bestaudio"}):
                args = host.argv(self.config, fixture.as_uri(), opts, root)
                selectors.append(args[args.index("-f") + 1])
            # Use the MP4 audio preference even for WebM to exercise its strict codec filter.
            command = host.media_command(self.config) + [
                "--enable-file-urls", "--load-info-json", str(fixture), "--simulate", "--print", "format_id",
                "-f", ",".join(selectors), "-S", "res,acodec:m4a"]
            selected = subprocess.check_output(command, encoding="utf-8").splitlines()
            self.assertEqual(selected, ["137+140", "401+251", "248+251", "248+251"])

    def test_clips_bitrates_and_repeat(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            source = root / "input.mp4"
            subprocess.run([self.tools / "ffmpeg/ffmpeg.exe", "-loglevel", "error",
                            "-f", "lavfi", "-i", "testsrc2=s=160x90:d=6",
                            "-f", "lavfi", "-i", "sine=frequency=250:d=6",
                            "-c:v", "libx264", "-c:a", "aac", source], check=True)
            folder = root / "downloads"
            fixture = root / "info.json"
            command = host.media_command(self.config) + ["--enable-file-urls", "--load-info-json", str(fixture)]

            def download(**opts):
                fmt = dict(format_id="h264", height=90, url=source.as_uri(), ext="mp4",
                           vcodec="avc1.4200", acodec="mp4a.40.2")
                if opts.get("section"):
                    # Select yt-dlp's FFmpeg section downloader. Input stays a local file URI.
                    fmt["protocol"] = "http"
                fixture.write_text(json.dumps(dict(id="fixture", title="Clip", extractor="generic", duration=6,
                                                   extractor_key="Generic", webpage_url=source.as_uri(),
                                                   formats=[fmt])))
                opts["outputDir"] = str(folder)
                job = host.Job(dict(url=source.as_uri(), options=opts), self.config)
                with patch.object(host, "media_command", return_value=command), patch.object(job, "event"):
                    return job.download()

            def check(opts, duration, bitrate=None):
                result = download(**opts)
                self.assertFalse(result["existing"])
                self.assertEqual(result["existingFiles"], [])
                file = Path(result["files"][0])
                data = json.loads(subprocess.check_output([self.probe, "-v", "error", "-of", "json",
                                       "-show_entries", "format=duration,bit_rate:stream=codec_name", file]))
                self.assertAlmostEqual(float(data["format"]["duration"]), duration, delta=0.15)
                if bitrate:
                    self.assertEqual([s["codec_name"] for s in data["streams"]], ["mp3"])
                    self.assertAlmostEqual(int(data["format"]["bit_rate"]), bitrate * 1000, delta=6000)
                else:
                    self.assertEqual({s["codec_name"] for s in data["streams"]}, {"h264", "aac"})
                return file

            first = check(dict(section=dict(start="0", end="2")), 2)
            original = first.read_bytes()
            second = check(dict(section=dict(start="2", end="6")), 4)
            self.assertNotEqual(first, second)
            same = download(section=dict(start="00:00", end="0:02.00"))
            self.assertTrue(same["existing"])
            self.assertEqual(same["existingFiles"], [str(first)])
            self.assertEqual(first.read_bytes(), original)
            low = check(dict(mode="audio", audioFormat="mp3", audioQuality="96K"), 6, 96)
            original = low.read_bytes()
            high = check(dict(mode="audio", audioFormat="mp3", audioQuality="320K"), 6, 320)
            self.assertNotEqual(low, high)
            same = download(mode="audio", audioFormat="mp3", audioQuality="96k")
            self.assertTrue(same["existing"])
            self.assertEqual(same["existingFiles"], [str(low)])
            self.assertEqual(low.read_bytes(), original)
            with self.assertRaisesRegex(ValueError, "WebM.*MKV.*MP4"):
                download(container="webm")
            self.assertEqual(set(folder.iterdir()), {first, second, low, high})

    def test_quality_and_subtitle_variants(self):
        tools = self.tools
        config = self.config
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            folder = root / "downloads"
            formats = []
            for height in (720, 1080):
                clip = root / f"{height}.mp4"
                subprocess.run([tools / "ffmpeg/ffmpeg.exe", "-loglevel", "error", "-f", "lavfi", "-i",
                                f"color=s=1920x{height}", "-frames:v", "1", "-c:v", "libx264", clip], check=True)
                formats.append(dict(format_id=str(height), height=height, url=clip.as_uri(), ext="mp4",
                                    vcodec="h264", acodec="none"))
            sub = root / "en.vtt"
            sub.write_text("WEBVTT\n\n00:00:00.000 --> 00:00:00.040\nHello\n", encoding="utf-8")
            fixture = root / "info.json"
            fixture.write_text(json.dumps(dict(id="fixture", title="Clip", extractor="generic",
                                               extractor_key="Generic", webpage_url=clip.as_uri(),
                                               formats=formats, subtitles={"en": [dict(url=sub.as_uri(), ext="vtt")]})))
            command = host.media_command(config) + ["--enable-file-urls", "--load-info-json", str(fixture)]

            def download(height, langs=None, embed=True):
                options = dict(quality=height, mode="video_only", outputDir=str(folder),
                               subtitles=dict(enabled=langs is not None, langs=langs, embed=embed, format="srt"))
                job = host.Job(dict(url=clip.as_uri(), options=options), config)
                with patch.object(host, "media_command", return_value=command), patch.object(job, "event"):
                    return Path(job.download()["files"][0])

            plain = download(720)
            other = download(1080)
            embedded = download(720, ["en"])
            external = download(720, ["en"], False)
            self.assertEqual(len({plain, other, embedded, external}), 4)
            self.assertTrue(external.with_suffix(".en.srt").is_file())
            for file, height, count in [(plain, 720, 0), (other, 1080, 0), (embedded, 720, 1)]:
                streams = json.loads(subprocess.check_output([tools / "ffmpeg/ffprobe.exe", "-v", "error",
                                     "-show_streams", "-of", "json", file]))["streams"]
                self.assertEqual(streams[0]["height"], height)
                self.assertEqual(sum(s["codec_type"] == "subtitle" for s in streams), count)
            before = set(folder.iterdir())
            with self.assertRaisesRegex(ValueError, "ru"):
                download(720, ["en", "ru"])
            self.assertEqual(set(folder.iterdir()), before)
