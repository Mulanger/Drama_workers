from __future__ import annotations

import shutil
from collections.abc import Callable
from typing import cast

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, Field

from app.config import assert_zero_keys
from app.pipeline import JobRequest, JobResult, UploadTargets, ValidationFailed, execute_job

BinProbe = Callable[[], dict[str, bool]]
JobRunner = Callable[[JobRequest], JobResult]


class UploadBody(BaseModel):
    mp4_16x9: str
    mp4_9x16: str
    thumbnail: str
    transcript: str


class JobBody(BaseModel):
    job_id: str = Field(min_length=1)
    source_url: str
    start_sec: int | None = None
    end_sec: int | None = None
    upload_urls: UploadBody


def default_bins() -> dict[str, bool]:
    return {
        "ffmpeg": shutil.which("ffmpeg") is not None,
        "ffprobe": shutil.which("ffprobe") is not None,
        "yt-dlp": shutil.which("yt-dlp") is not None,
    }


def _default_runner(job: JobRequest) -> JobResult:
    from app.media import (
        download_public_media,
        render_with_ffmpeg,
        transcribe_with_faster_whisper,
        upload_presigned,
    )

    return execute_job(
        job,
        download_public_media,
        render_with_ffmpeg,
        transcribe_with_faster_whisper,
        upload_presigned,
    )


def create_app(runner: JobRunner | None = None, bins: BinProbe | None = None) -> FastAPI:
    assert_zero_keys()
    app = FastAPI(title="Bot B", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.runner = runner or _default_runner
    app.state.bins = bins or default_bins

    @app.get("/healthz")
    def healthz() -> dict[str, bool]:
        return {"ok": True}

    @app.get("/readyz")
    def readyz() -> dict[str, object]:
        report = cast(BinProbe, app.state.bins)()
        ready = all(report.values())
        if not ready:
            raise HTTPException(status_code=503, detail={"ready": False, "bins": report})
        return {"ready": True, "bins": report}

    @app.post("/jobs")
    def jobs(body: JobBody) -> dict[str, object]:
        request = JobRequest(
            job_id=body.job_id,
            source_url=body.source_url,
            start_sec=body.start_sec,
            end_sec=body.end_sec,
            upload_urls=UploadTargets(
                mp4_16x9=body.upload_urls.mp4_16x9,
                mp4_9x16=body.upload_urls.mp4_9x16,
                thumbnail=body.upload_urls.thumbnail,
                transcript=body.upload_urls.transcript,
            ),
        )
        try:
            result = cast(JobRunner, app.state.runner)(request)
        except ValidationFailed as exc:
            raise HTTPException(
                status_code=400, detail={"status": "failed", "error": str(exc)}
            ) from None
        except Exception:
            raise HTTPException(
                status_code=500, detail={"status": "failed", "error": "media_failed"}
            ) from None
        return {
            "job_id": result.job_id,
            "status": result.status,
            "files": [
                {"name": item.name, "bytes": item.byte_count, "sha256": item.sha256}
                for item in result.files
            ],
            "transcript": {"text": result.transcript_text},
            "duration_sec": result.duration_sec,
        }

    return app


app = create_app()
