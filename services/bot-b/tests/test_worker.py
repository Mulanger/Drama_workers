from __future__ import annotations

import hashlib
from pathlib import Path

import httpx
import pytest
from app.config import ZeroKeyViolation, assert_zero_keys, forbidden_names
from app.main import create_app
from app.media import upload_presigned
from app.pipeline import (
    FileResult,
    JobRequest,
    MediaError,
    RenderedMedia,
    TranscriptFile,
    UploadTargets,
    execute_job,
)
from app.urls import redact_url, validate_presigned_put, validate_public_https_url
from app.workspace import wipe_workspace
from fastapi.testclient import TestClient


def signed(name: str, expires: int = 3600) -> str:
    return (
        "https://example.r2.cloudflarestorage.com/receipts/staging/job-1/"
        f"{name}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA%2F20261217%2Fauto%2Fs3%2Faws4_request"
        f"&X-Amz-Date=20261217T000000Z&X-Amz-Expires={expires}&X-Amz-SignedHeaders=host"
        "&X-Amz-Signature=abcdef0123456789"
    )


def request() -> JobRequest:
    return JobRequest(
        job_id="job-1",
        source_url="https://www.twitch.tv/videos/123",
        start_sec=0,
        end_sec=30,
        upload_urls=UploadTargets(
            mp4_16x9=signed("clip-16x9.mp4"),
            mp4_9x16=signed("clip-9x16.mp4"),
            thumbnail=signed("thumbnail.jpg"),
            transcript=signed("transcript.json"),
        ),
    )


def test_zero_key_rejects_forbidden_names_without_values(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SUPABASE_SERVICE_ROLE_KEY", "not-a-real-value")
    with pytest.raises(ZeroKeyViolation) as caught:
        assert_zero_keys()
    assert "SUPABASE_SERVICE_ROLE_KEY" in caught.value.names
    assert "not-a-real-value" not in str(caught.value)
    monkeypatch.delenv("SUPABASE_SERVICE_ROLE_KEY")
    assert forbidden_names({"TWITCH_CLIENT_SECRET": "   "}) == []
    assert forbidden_names({"R2_SECRET_ACCESS_KEY": "present"}) == ["R2_SECRET_ACCESS_KEY"]


def test_refuses_app_when_a_secret_is_present(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("RADAR_ADMIN_TOKEN", "radar-token-value")
    with pytest.raises(ZeroKeyViolation):
        create_app()
    monkeypatch.delenv("RADAR_ADMIN_TOKEN")


def test_presigned_and_public_url_rules() -> None:
    validate_public_https_url("https://www.twitch.tv/videos/1")
    validate_presigned_put(signed("clip-16x9.mp4"))
    with pytest.raises(ValueError):
        validate_public_https_url("http://www.twitch.tv/videos/1")
    with pytest.raises(ValueError):
        validate_public_https_url("https://localhost/video.mp4")
    with pytest.raises(ValueError):
        validate_public_https_url("https://169.254.169.254/latest/meta-data")
    with pytest.raises(ValueError):
        validate_public_https_url("file:///tmp/video.mp4")
    with pytest.raises(ValueError):
        validate_presigned_put(
            "https://example.com/public/clip.mp4?X-Amz-Signature=abc&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600"
        )
    with pytest.raises(ValueError):
        validate_presigned_put(signed("clip.mp4", expires=7200))
    redacted = redact_url(signed("clip.mp4"))
    assert "X-Amz-Signature" not in redacted
    assert "/staging/" in redacted


def _writer(workspace: Path, name: str, payload: bytes) -> Path:
    path = workspace / name
    path.write_bytes(payload)
    return path


def test_success_and_failure_both_wipe_the_workspace(tmp_path: Path) -> None:
    seen: dict[str, Path] = {}

    def download(url: str, workspace: Path) -> Path:
        assert url.startswith("https://www.twitch.tv/")
        seen["path"] = workspace
        return _writer(workspace, "source.mp4", b"video")

    def render(source: Path, workspace: Path, start: int | None, end: int | None) -> RenderedMedia:
        assert start == 0 and end == 30
        return RenderedMedia(
            media_path=source,
            files={
                "mp4_16x9": _writer(workspace, "wide.mp4", b"wide"),
                "mp4_9x16": _writer(workspace, "tall.mp4", b"tall"),
                "thumbnail": _writer(workspace, "thumb.jpg", b"jpg"),
            },
        )

    def transcribe(media: Path, workspace: Path) -> TranscriptFile:
        path = _writer(workspace, "transcript.json", b'{"text":"hello"}')
        return TranscriptFile(path=path, text="hello")

    def upload(files: dict[str, Path], transcript: Path, urls: UploadTargets) -> list[FileResult]:
        assert "/staging/" in urls.mp4_16x9
        payload = files["mp4_16x9"].read_bytes()
        return [
            FileResult(
                name="mp4_16x9",
                byte_count=len(payload),
                sha256=hashlib.sha256(payload).hexdigest(),
            ),
            FileResult(name="transcript", byte_count=transcript.stat().st_size, sha256="abc"),
        ]

    result = execute_job(
        request(),
        download,
        render,
        transcribe,
        upload,
        workspace_root=tmp_path,
    )
    assert result.status == "succeeded"
    assert result.transcript_text == "hello"
    assert seen["path"].exists() is False

    def explode(url: str, workspace: Path) -> Path:
        seen["failed"] = workspace
        _writer(workspace, "partial.bin", b"secret-bytes")
        raise RuntimeError("https://example/staging/file?X-Amz-Signature=supersecret")

    with pytest.raises(MediaError) as caught:
        execute_job(request(), explode, render, transcribe, upload, workspace_root=tmp_path)
    assert str(caught.value) == "media_failed"
    assert "X-Amz-Signature" not in str(caught.value)
    assert seen["failed"].exists() is False
    assert list(tmp_path.glob("job-*")) == []


def test_invalid_upload_never_downloads_and_still_wipes(tmp_path: Path) -> None:
    called = {"download": 0}

    def download(url: str, workspace: Path) -> Path:
        called["download"] += 1
        return _writer(workspace, "source.mp4", b"video")

    bad = request()
    bad = JobRequest(
        job_id=bad.job_id,
        source_url=bad.source_url,
        start_sec=bad.start_sec,
        end_sec=bad.end_sec,
        upload_urls=UploadTargets(
            mp4_16x9="https://example.com/not-staging/file.mp4?X-Amz-Signature=a&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=3600",
            mp4_9x16=bad.upload_urls.mp4_9x16,
            thumbnail=bad.upload_urls.thumbnail,
            transcript=bad.upload_urls.transcript,
        ),
    )
    with pytest.raises(ValueError):
        execute_job(
            bad,
            download,
            lambda *_args: (_ for _ in ()).throw(AssertionError("render")),
            lambda *_args: (_ for _ in ()).throw(AssertionError("transcribe")),
            lambda *_args: (_ for _ in ()).throw(AssertionError("upload")),
            workspace_root=tmp_path,
        )
    assert called["download"] == 0
    assert list(tmp_path.glob("job-*")) == []


def test_uploader_sends_bytes_only_to_the_presigned_url(tmp_path: Path) -> None:
    wide = tmp_path / "wide.mp4"
    tall = tmp_path / "tall.mp4"
    thumb = tmp_path / "thumb.jpg"
    transcript = tmp_path / "transcript.json"
    wide.write_bytes(b"wide")
    tall.write_bytes(b"tall")
    thumb.write_bytes(b"thumb")
    transcript.write_bytes(b"{}")
    captured: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        captured.append(str(request.url))
        assert request.content
        return httpx.Response(200)

    client = httpx.Client(transport=httpx.MockTransport(handler))
    results = upload_presigned(
        {"mp4_16x9": wide, "mp4_9x16": tall, "thumbnail": thumb},
        transcript,
        request().upload_urls,
        client,
    )
    assert len(results) == 4
    assert all("/staging/" in url for url in captured)
    client.close()


def test_http_job_hides_internal_errors_and_reports_health() -> None:
    def runner(job: JobRequest) -> object:
        raise RuntimeError(f"leak {job.upload_urls.mp4_16x9}")

    app = create_app(runner=runner, bins=lambda: {"ffmpeg": True, "ffprobe": True, "yt-dlp": True})  # type: ignore[arg-type]
    client = TestClient(app)
    health = client.get("/healthz")
    assert health.status_code == 200
    ready = client.get("/readyz")
    assert ready.status_code == 200
    response = client.post(
        "/jobs",
        json={
            "job_id": "job-1",
            "source_url": "https://www.twitch.tv/videos/123",
            "start_sec": 0,
            "end_sec": 15,
            "upload_urls": {
                "mp4_16x9": signed("a.mp4"),
                "mp4_9x16": signed("b.mp4"),
                "thumbnail": signed("c.jpg"),
                "transcript": signed("d.json"),
            },
        },
    )
    assert response.status_code == 500
    assert "X-Amz-Signature" not in response.text
    assert "abcdef" not in response.text
    missing = create_app(bins=lambda: {"ffmpeg": False, "ffprobe": True, "yt-dlp": True})
    assert TestClient(missing).get("/readyz").status_code == 503


def test_wipe_helper_removes_a_directory(tmp_path: Path) -> None:
    path = tmp_path / "job-left"
    path.mkdir()
    (path / "file.bin").write_bytes(b"x")
    wipe_workspace(path)
    assert path.exists() is False
