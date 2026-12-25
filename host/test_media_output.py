"""Offline tests for download arguments, publication and terminal events."""
import io
import json
from pathlib import Path
import runpy
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

import ytdl_host as host


PLUGINS = Path(__file__).parent / "yt-dlp-plugins/ytgrabber/yt_dlp_plugins/postprocessor"


class MediaOutputTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        command = patch.object(host, "media_command", return_value=["yt-dlp"])
        command.start()
        self.addCleanup(command.stop)

    def template(self, **options):
        args = host.argv({}, "https://example.org/clip", options, self.root)
        return args[args.index("-o") + 1]

    def test_variant_keys_and_normalization(self):
        base = self.template()
        self.assertEqual(self.template(rateLimit="1M", noOverwrites=False, concurrentFragments=1), base)
        self.assertEqual(self.template(quality=720), self.template(quality="720"))
        self.assertEqual(self.template(section={"start": "1:30", "end": "2:03.400"}),
                         self.template(section={"start": "90", "end": "123.4"}))
        self.assertEqual(self.template(sponsorblock=["intro", "outro"]),
                         self.template(sponsorblock=["outro", "intro", "intro"]))
        self.assertIn("%(id)s", self.template(filenameTemplate="Clip.%(ext)s"))
        options = [dict(), dict(embedMetadata=False), dict(fps60=False), dict(preferCompat=False),
                   dict(quality=720), dict(quality=1080), dict(container="mkv"), dict(splitChapters=True),
                   dict(formatId="22"), dict(formatId="23"), dict(mode="video_only"),
                   dict(sponsorblock=["intro"]), dict(sponsorblock=["outro"]),
                   dict(section={"end": "2"}), dict(section={"start": "2", "end": "6"}),
                   dict(mode="audio", audioFormat="mp3", audioQuality="96K"),
                   dict(mode="audio", audioFormat="mp3", audioQuality="320K"),
                   dict(mode="audio", audioFormat="m4a", audioQuality="96K")]
        self.assertEqual(len({self.template(**opts) for opts in options}), len(options))
        for invalid in (dict(start="00:04", end="3"), dict(start="bad"), dict(end="0")):
            with self.assertRaises(ValueError):
                self.template(section=invalid)
        with self.assertRaises(ValueError):
            self.template(cookiesFromBrowser="unsupported")

    def test_mixed_playlist(self):
        old, new = self.root / "old.mp4", self.root / "new.mp4"
        old.write_bytes(b"old")
        new.write_bytes(b"new")
        messages = [prefix + json.dumps(str(path)) for prefix, path in
                    [("__E__", old), ("__F__", new), ("__E__", old)]]
        proc = Mock(stdout=io.StringIO("\n".join(messages)), wait=lambda: 0)
        job = host.Job({"url": "https://example.org/clip", "options": {"playlist": True}},
                       {"defaultDir": str(self.root)})
        with patch.object(host, "launch", return_value=proc):
            result = job.download()
        self.assertEqual(result["files"], [str(old), str(new)])
        self.assertFalse(result["existing"])
        self.assertEqual(result["existingFiles"], [str(old)])

    def test_cancel_keeps_completed_items(self):
        job = host.Job({}, {})
        saved = str(self.root / "saved.mp4")
        old = str(self.root / "old.mp4")
        job.files = [old, saved]
        job.existing_files = [old]
        job.cancelled = True
        with patch.dict(host.ACTIVE, {job.id: job}), patch.object(host, "schedule"), patch.object(host, "logger"), \
                patch.object(host, "send") as send, patch.object(host, "register_results") as register, \
                patch.object(job, "download", side_effect=ValueError("terminated")):
            job.run()
        send.assert_called_once_with(jobId=job.id, type="cancelled", files=[old, saved])
        register.assert_called_once_with([saved])

    def test_output_race_preserves_first_download(self):
        common = Mock(PostProcessor=object)
        utils = Mock(PostProcessingError=ValueError, ExtractorError=ValueError)
        with patch.dict(sys.modules, {"yt_dlp.postprocessor.common": common, "yt_dlp.utils": utils}):
            cls = runpy.run_path(str(PLUGINS / "grabber_output.py"))["GrabberOutputPP"]
        jobs = []
        for index in range(2):
            work = self.root / f".ytgrabber-{index}"
            work.mkdir()
            source = work / "Clip.mp4"
            source.write_bytes(bytes([index]))
            output = cls.__new__(cls)
            output.publish = True
            output.conflict = "Conflict"
            output._downloader = Mock()
            output.get_param = {"paths": {"home": str(work)}, "overwrites": False}.get
            jobs.append((output, {"filepath": str(source)}))
        jobs[0][0].run(jobs[0][1])
        with self.assertRaisesRegex(ValueError, "Conflict"):
            jobs[1][0].run(jobs[1][1])
        self.assertEqual((self.root / "Clip.mp4").read_bytes(), bytes([0]))
        jobs[1][0]._downloader.to_stdout.assert_not_called()

    def test_language_tags_before_names(self):
        utils = Mock()
        utils.ISO639Utils.short2long.side_effect = {"en": "eng", "ru": "rus"}.get
        with patch.dict(sys.modules, {"yt_dlp.postprocessor.ffmpeg": Mock(FFmpegPostProcessor=object),
                                      "yt_dlp.utils": utils}):
            missing = runpy.run_path(str(PLUGINS / "check_subtitles.py"))["missing_tracks"]
        selected = {"en": {"name": "CC"}, "ru": {"name": "CC"}}
        russian = {"tags": {"language": "rus", "title": "CC"}}
        english = {"tags": {"language": "eng"}}
        unnamed = {"tags": {"language": "und", "handler_name": "CC"}}
        self.assertEqual(missing({"en": selected["en"]}, [russian]), ["en"])
        for pair in ([english, russian], [russian, english], [unnamed, english], [english, unnamed]):
            self.assertEqual(missing(selected, pair), [])
        self.assertEqual(len(missing(selected, [unnamed])), 1)
        self.assertEqual(missing({"en-US": {}}, [english]), [])
