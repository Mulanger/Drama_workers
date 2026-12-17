from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from app.urls import validate_presigned_put, validate_public_https_url
from app.workspace import make_workspace, wipe_workspace


class MediaError(RuntimeError):
    pass


class ValidationFailed(ValueError):
    pass


@dataclass(frozen=True)
class UploadTargets:
    mp4_16x9: str
    mp4_9x16: str
    thumbnail: str
    transcript: str


@dataclass(frozen=True)
class JobRequest:
    job_id: str
    source_url: str
    start_sec: int | None
    end_sec: int | None
    upload_urls: UploadTargets


@dataclass(frozen=True)
class FileResult:
    name: str
    byte_count: int
    sha256: str


@dataclass(frozen=True)
class RenderedMedia:
    media_path: Path
    files: dict[str, Path]


@dataclass(frozen=True)
class TranscriptFile:
    path: Path
    text: str


@dataclass(frozen=True)
class JobResult:
    job_id: str
    status: str
    files: list[FileResult]
    transcript_text: str
    duration_sec: float


Downloader = Callable[[str, Path], Path]
Renderer = Callable[[Path, Path, int | None, int | None], RenderedMedia]
Transcriber = Callable[[Path, Path], TranscriptFile]
Uploader = Callable[[dict[str, Path], Path, UploadTargets], list[FileResult]]


def validate_job(job: JobRequest) -> None:
    if not job.job_id.strip():
        raise ValidationFailed("job_id is required")
    try:
        validate_public_https_url(job.source_url)
    except ValueError as exc:
        raise ValidationFailed(str(exc)) from None
    if job.start_sec is not None and job.start_sec < 0:
        raise ValidationFailed("start_sec must be >= 0")
    if job.end_sec is not None and job.start_sec is not None and job.end_sec <= job.start_sec:
        raise ValidationFailed("end_sec must be greater than start_sec")
    window = None if job.end_sec is None or job.start_sec is None else job.end_sec - job.start_sec
    if window is not None and window > 15 * 60:
        raise ValidationFailed("clip window must be 15 minutes or less")
    for url in (
        job.upload_urls.mp4_16x9,
        job.upload_urls.mp4_9x16,
        job.upload_urls.thumbnail,
        job.upload_urls.transcript,
    ):
        try:
            validate_presigned_put(url)
        except ValueError as exc:
            raise ValidationFailed(str(exc)) from None


def execute_job(
    job: JobRequest,
    downloader: Downloader,
    renderer: Renderer,
    transcriber: Transcriber,
    uploader: Uploader,
    *,
    workspace_root: Path | None = None,
) -> JobResult:
    workspace = make_workspace(workspace_root)
    try:
        validate_job(job)
        try:
            source = downloader(job.source_url, workspace)
            rendered = renderer(source, workspace, job.start_sec, job.end_sec)
            transcript = transcriber(rendered.media_path, workspace)
            files = uploader(rendered.files, transcript.path, job.upload_urls)
        except (ValidationFailed, MediaError):
            raise
        except Exception:
            raise MediaError("media_failed") from None
        return JobResult(
            job_id=job.job_id,
            status="succeeded",
            files=files,
            transcript_text=transcript.text,
            duration_sec=0,
        )
    finally:
        wipe_workspace(workspace)
