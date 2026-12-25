"""Publish verified, complete playlist items from a private job directory."""
import json
from pathlib import Path

from yt_dlp.postprocessor.common import PostProcessor
from yt_dlp.utils import ExtractorError, PostProcessingError


class GrabberOutputPP(PostProcessor):
    def __init__(self, downloader=None, language="ru", publish=None, audio_best=None):
        super().__init__(downloader)
        self.publish = publish
        self.audio_best = audio_best
        self.conflict = "File name conflict" if language == "en" else "Конфликт имён файлов"

    def report(self, info, path, existing):
        self._downloader.to_stdout(("__E__" if existing else "__F__") + json.dumps(str(path)))
        self._downloader.to_stdout("__T__" + json.dumps(info.get("title") or path.stem))

    def existing(self, info, *, incomplete):
        # yt-dlp still runs its postprocessors on a previously downloaded file
        # with --no-overwrites. Skip the item before that can change the file.
        if incomplete:
            return None
        source = Path(self._downloader.prepare_filename(info))
        target = self.work.parent / source.name
        ext = self.get_param("final_ext")
        if self.audio_best:
            # With -x --audio-format best the extension follows the audio
            # codec, even when the source was a combined MP4 or WebM stream.
            codec = (info.get("acodec") or "").lower().split(".")[0]
            ext = {"mp4a": "m4a", "aac": "m4a", "opus": "opus", "vorbis": "ogg",
                   "flac": "flac", "mp3": "mp3"}.get(codec)
        if ext and source.suffix == "." + info["ext"]:
            target = target.with_suffix("." + ext)
        if target.is_symlink() or (target.exists() and (not target.is_file() or not target.stat().st_size)):
            raise ExtractorError(self.conflict, expected=True)
        if target.is_file():
            self.report(info, target, True)
            return "Existing file"
        return None

    def run(self, info):
        self.work = Path(self.get_param("paths")["home"])
        if not self.work.is_absolute() or not self.work.name.startswith(".ytgrabber-"):
            raise PostProcessingError(self.conflict)
        if not self.publish:
            if not self.get_param("overwrites"):
                self._downloader.params["match_filter"] = self.existing
            return [], info

        # This runs after subtitle validation and before yt-dlp starts the
        # next playlist entry. Publish sidecars first, then the main file.
        media = Path(info["filepath"])
        if media.parent != self.work or not media.is_file() or not media.stat().st_size:
            raise PostProcessingError(self.conflict)
        outputs = sorted(p for p in self.work.iterdir() if p != media and p.is_file()) + [media]
        overwrite = self.get_param("overwrites")
        try:
            for path in outputs:
                target = self.work.parent / path.name
                if path.is_symlink() or target.is_symlink() or (not overwrite and target.exists()):
                    raise PostProcessingError(self.conflict)
            for path in outputs:
                target = self.work.parent / path.name
                # Windows rename fails atomically on an existing destination,
                # even if another host publishes it after the check above.
                if overwrite:
                    path.replace(target)
                else:
                    path.rename(target)
        except FileExistsError as exc:
            raise PostProcessingError(self.conflict) from exc
        info["filepath"] = str(target)
        self.report(info, target, False)
        return [], info
