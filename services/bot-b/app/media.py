from __future__ import annotations

import hashlib
import json
import os
import subprocess
from pathlib import Path

import httpx

from app.pipeline import FileResult, RenderedMedia, TranscriptFile, UploadTargets
from app.urls import redact_url, validate_presigned_put, validate_public_https_url

MAX_MEDIA_SECONDS = 15 * 60


class MediaToolError(RuntimeError):
    pass


def download_public_media(url: str, workspace: Path) -> Path:
    validate_public_https_url(url)
    target = workspace / "source.%(ext)s"
    completed = subprocess.run(
        [
            "yt-dlp",
            "--no-playlist",
            "--no-progress",
            "--restrict-filenames",
            "-o",
            str(target),
            url,
        ],
        cwd=workspace,
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise MediaToolError("download_failed")
    files = [
        path for path in workspace.iterdir() if path.is_file() and path.name.startswith("source.")
    ]
    if len(files) != 1:
        raise MediaToolError("download_failed")
    return files[0]


def render_with_ffmpeg(
    source: Path,
    workspace: Path,
    start_sec: int | None,
    end_sec: int | None,
) -> RenderedMedia:
    duration = _probe_duration(source)
    if start_sec is None and end_sec is None and duration > MAX_MEDIA_SECONDS:
        raise MediaToolError("media_too_long")
    wide = workspace / "clip-16x9.mp4"
    tall = workspace / "clip-9x16.mp4"
    thumb = workspace / "thumbnail.jpg"
    _run_ffmpeg(_cut_command(source, wide, start_sec, end_sec, "wide"))
    _run_ffmpeg(_cut_command(source, tall, start_sec, end_sec, "tall"))
    thumb_at = str(start_sec or 0)
    _run_ffmpeg(
        [
            "ffmpeg",
            "-y",
            "-ss",
            thumb_at,
            "-i",
            str(source),
            "-frames:v",
            "1",
            str(thumb),
        ]
    )
    return RenderedMedia(
        media_path=wide,
        files={"mp4_16x9": wide, "mp4_9x16": tall, "thumbnail": thumb},
    )


def transcribe_with_faster_whisper(media: Path, workspace: Path) -> TranscriptFile:
    from faster_whisper import WhisperModel  # type: ignore[import-not-found]

    cache = os.environ.get("WHISPER_CACHE", "/opt/whisper")
    model_name = os.environ.get("WHISPER_MODEL", "tiny")
    model = WhisperModel(model_name, device="cpu", compute_type="int8", download_root=cache)
    segments, _info = model.transcribe(str(media))
    collected: list[dict[str, float | str]] = []
    parts: list[str] = []
    for segment in segments:
        text = segment.text.strip()
        parts.append(text)
        collected.append({"start": float(segment.start), "end": float(segment.end), "text": text})
    transcript = {"text": " ".join(parts).strip(), "segments": collected}
    path = workspace / "transcript.json"
    path.write_text(json.dumps(transcript), encoding="utf-8")
    return TranscriptFile(path=path, text=str(transcript["text"]))


def upload_presigned(
    files: dict[str, Path],
    transcript: Path,
    urls: UploadTargets,
    client: httpx.Client | None = None,
) -> list[FileResult]:
    mapping = {
        "mp4_16x9": (files["mp4_16x9"], urls.mp4_16x9, "video/mp4"),
        "mp4_9x16": (files["mp4_9x16"], urls.mp4_9x16, "video/mp4"),
        "thumbnail": (files["thumbnail"], urls.thumbnail, "image/jpeg"),
        "transcript": (transcript, urls.transcript, "application/json"),
    }
    own_client = client is None
    http = client or httpx.Client(timeout=60)
    results: list[FileResult] = []
    try:
        for name, (path, url, content_type) in mapping.items():
            validate_presigned_put(url)
            data = path.read_bytes()
            response = http.put(url, content=data, headers={"content-type": content_type})
            if response.status_code >= 400:
                raise MediaToolError(f"upload_failed:{name}:{redact_url(url)}")
            results.append(
                FileResult(name=name, byte_count=len(data), sha256=hashlib.sha256(data).hexdigest())
            )
    finally:
        if own_client:
            http.close()
    return results


def _probe_duration(source: Path) -> float:
    completed = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            str(source),
        ],
        capture_output=True,
        text=True,
        check=False,
    )
    if completed.returncode != 0:
        raise MediaToolError("probe_failed")
    try:
        return float(completed.stdout.strip() or "0")
    except ValueError as exc:
        raise MediaToolError("probe_failed") from exc


def _cut_command(
    source: Path,
    target: Path,
    start_sec: int | None,
    end_sec: int | None,
    shape: str,
) -> list[str]:
    video_filter = (
        "scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2"
        if shape == "wide"
        else "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280"
    )
    command = ["ffmpeg", "-y"]
    if start_sec is not None:
        command.extend(["-ss", str(start_sec)])
    if end_sec is not None:
        command.extend(["-to", str(end_sec)])
    command.extend(
        [
            "-i",
            str(source),
            "-vf",
            video_filter,
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-movflags",
            "+faststart",
            str(target),
        ]
    )
    return command


def _run_ffmpeg(command: list[str]) -> None:
    completed = subprocess.run(command, capture_output=True, text=True, check=False)
    if completed.returncode != 0:
        raise MediaToolError("render_failed")
