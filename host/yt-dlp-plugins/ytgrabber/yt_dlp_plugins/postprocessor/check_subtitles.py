import re
from pathlib import Path

from yt_dlp.postprocessor.ffmpeg import FFmpegPostProcessor
from yt_dlp.utils import ExtractorError, ISO639Utils, PostProcessingError


def language_tag(code):
    base = (code or "").lower().replace("_", "-").split("-")[0]
    if not re.fullmatch("[a-z]{2,3}", base) or base in ("und", "mul", "zxx", "mis"):
        return None
    return ISO639Utils.short2long(base) or base


def missing_tracks(selected, streams):
    remaining = dict(selected)
    untagged = []
    for stream in streams:
        tags = stream.get("tags") or {}
        language = language_tag(tags.get("language"))
        if not language:
            untagged.append(tags)
            continue
        # A generic title such as "CC" must never override a language tag.
        for code in remaining:
            if language_tag(code) == language:
                del remaining[code]
                break
    for code, sub in list(remaining.items()):
        name = sub.get("name")
        for index, tags in enumerate(untagged):
            if name and name in (tags.get("handler_name"), tags.get("title")):
                untagged.pop(index)
                del remaining[code]
                break
    return list(remaining)


class CheckSubtitlesPP(FFmpegPostProcessor):
    def __init__(self, downloader=None, language="ru", output=None):
        super().__init__(downloader)
        self.language = language
        self.output = output

    def run(self, info):
        selected = info.get("requested_subtitles") or {}
        requested = self.get_param("subtitleslangs") or []
        missing = [code for code in requested if code != "all" and re.fullmatch(r"[\w][\w-]*", code)
                   and code not in selected]
        if missing or not selected:
            message = "Selected subtitles unavailable" if self.language == "en" else "Выбранные субтитры недоступны"
            # yt-dlp can continue downloading after a preprocessing PostProcessingError.
            raise ExtractorError(f"{message}: {', '.join(missing or requested)}", expected=True)

        if self.output == "embed":
            streams = self.get_metadata_object(info["filepath"], ["-select_streams", "s"])["streams"]
            missing = missing_tracks(selected, streams)
        elif self.output == "sidecar":
            folder = Path(info["filepath"]).parent
            for code, sub in selected.items():
                path = folder / Path(sub.get("filepath") or "").name
                if not path.is_file() or not path.stat().st_size:
                    missing.append(code)

        if missing:
            message = "Subtitles missing from output" if self.language == "en" else "В результате отсутствуют субтитры"
            raise PostProcessingError(f"{message}: {', '.join(missing)}")
        return [], info
