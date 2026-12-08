"""VieNeu Cloud API v4 integration.

The API key is read at runtime from VIENEU_API_KEY; it is never returned to the
browser, included in logs, or persisted in generated project archives.
"""
from __future__ import annotations

import json
import os
import secrets
import threading
import time
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

API_BASE = "https://api.vieneu.io/api/v1"
VOICE_CATALOG_URL = f"{API_BASE}/voices?engine=v4"
MAX_TEXT_CHARS = 6000  # original input is still capped at 3,000 chars by the Flask route
MAX_TEST_KEY_WORDS = 100
SYNC_MAX_WORDS = 100
ASYNC_POLL_INTERVAL_SECONDS = 2.5
ASYNC_MAX_WAIT_SECONDS = 30 * 60


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class VieNeuCloudTTSService:
    """Small asynchronous job facade matching the local TTS service contract."""

    def __init__(
        self,
        output_dir: Path | str,
        *,
        key_provider: Callable[[], str | None] | None = None,
        opener: Callable[..., Any] | None = None,
        max_workers: int = 2,
    ) -> None:
        self.output_dir = Path(output_dir).resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.key_provider = key_provider or (lambda: os.environ.get("VIENEU_API_KEY", "").strip() or None)
        self.opener = opener or urlopen
        self._executor = ThreadPoolExecutor(max_workers=max(1, min(4, max_workers)),
                                             thread_name_prefix="vieneu-cloud")
        self.poll_interval_seconds = ASYNC_POLL_INTERVAL_SECONDS
        self.max_wait_seconds = ASYNC_MAX_WAIT_SECONDS
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._voices_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._provider_jobs: dict[str, dict[str, Any]] = {}
        self._batch_wakeup = threading.Event()
        self._poller_stop = threading.Event()
        self._poller_thread = threading.Thread(
            target=self._batch_poll_loop,
            name="vieneu-cloud-batch-poller",
            daemon=True,
        )
        self._poller_thread.start()

    def _key(self) -> str | None:
        value = self.key_provider()
        return value.strip() if isinstance(value, str) and value.strip() else None

    def status(self) -> dict[str, Any]:
        key = self._key()
        key_kind = "test" if key and key.startswith("vn_test_") else ("live" if key else "unset")
        return {
            "available": True,
            "configured": bool(key),
            "key_kind": key_kind,
            "test_key_word_limit": MAX_TEST_KEY_WORDS if key_kind == "test" else None,
            "engine": "v4",
            "model": "VieNeu Cloud V4",
            "default_voice": "Adam Tốp Tốp",
            "api_base": API_BASE,
        }

    def list_voices(self, *, force: bool = False) -> list[dict[str, Any]]:
        now = time.monotonic()
        with self._lock:
            if not force and self._voices_cache and now - self._voices_cache[0] < 300:
                return [dict(v) for v in self._voices_cache[1]]

        headers = {"Accept": "application/json", "User-Agent": "Threads-Research-Desk/1.0"}
        key = self._key()
        if key:
            headers["Authorization"] = f"Bearer {key}"
        request = Request(VOICE_CATALOG_URL, headers=headers, method="GET")
        try:
            with self.opener(request, timeout=20) as response:
                payload = json.loads(response.read().decode("utf-8"))
        except (HTTPError, URLError, TimeoutError, OSError, ValueError) as exc:
            detail = self._error_detail(exc)
            raise RuntimeError(f"Không tải được danh sách giọng VieNeu Cloud V4: {detail}") from exc

        raw_voices = payload.get("voices", []) if isinstance(payload, dict) else []
        voices: list[dict[str, Any]] = []
        for item in raw_voices:
            if not isinstance(item, dict):
                continue
            voice_id = str(item.get("id") or item.get("name") or "").strip()
            name = str(item.get("name") or item.get("id") or "").strip()
            if not voice_id or not name:
                continue
            voices.append({
                "id": voice_id,
                "label": name,
                "name": name,
                "description": str(item.get("description") or ""),
                "gender": str(item.get("gender") or ""),
                "region": str(item.get("region") or ""),
                "kind": str(item.get("kind") or "catalog"),
                "engine": str(item.get("engine") or "v4"),
            })
        if not voices:
            raise RuntimeError("VieNeu Cloud trả về danh sách giọng trống.")
        def is_adam_top_top(voice: dict[str, Any]) -> bool:
            identity = f"{voice['id']} {voice['name']}".casefold()
            return "adam" in identity and ("tốp tốp" in identity or "top top" in identity)

        voices.sort(key=lambda voice: (0 if is_adam_top_top(voice) else 1, voice["name"].casefold()))
        with self._lock:
            self._voices_cache = (time.monotonic(), voices)
        return [dict(v) for v in voices]

    def submit_synthesis(self, text: str, voice: str) -> str:
        key = self._key()
        if not key:
            raise RuntimeError("Chưa cấu hình VIENEU_API_KEY. Hãy mở Cài đặt trên giao diện, nhập key và lưu; không cần khởi động lại.")
        if not isinstance(text, str) or not text.strip():
            raise ValueError("Nội dung tạo giọng đang trống.")
        if len(text) > MAX_TEXT_CHARS:
            raise ValueError(f"Văn bản vượt quá {MAX_TEXT_CHARS} ký tự.")
        if key.startswith("vn_test_") and len(text.split()) > MAX_TEST_KEY_WORDS:
            raise ValueError(
                "API key thử nghiệm vn_test_ chỉ cho phép tối đa 100 từ mỗi yêu cầu. "
                "Hãy thay bằng key thương mại mới hoặc chia nội dung thành các phân cảnh ngắn hơn."
            )
        selected_voice = str(voice or "").strip()
        if not selected_voice:
            raise ValueError("Chưa chọn giọng VieNeu Cloud.")

        job_id = secrets.token_urlsafe(14)
        word_count = len(text.split())
        synthesis_mode = "sync" if word_count <= SYNC_MAX_WORDS else "async"
        job = {
            "id": job_id,
            "job_id": job_id,
            "provider": "cloud",
            "mode": synthesis_mode,
            "status": "queued",
            "phase": "queued",
            "progress_percent": 0,
            "progress_indeterminate": False,
            "message": "Đã gửi yêu cầu tới VieNeu Cloud V4.",
            "voice": selected_voice,
            "voice_id": selected_voice,
            "created_at": _now(),
            "created_epoch": time.time(),
            "audio_path": None,
            "error": None,
        }
        with self._lock:
            self._prune_locked()
            self._jobs[job_id] = job
        self._executor.submit(self._run_job, job_id, text, selected_voice, key)
        return job_id

    def _run_job(self, job_id: str, text: str, voice: str, key: str) -> None:
        output_path = self.output_dir / f"vieneu-cloud-{job_id}.wav"
        job = self.get_job(job_id) or {}
        mode = job.get("mode", "sync")
        self._update(job_id, status="running", phase="synthesizing", progress_percent=20,
                     progress_indeterminate=True,
                     message=("VieNeu Cloud V4 đang tạo WAV…" if mode == "sync"
                              else "VieNeu Cloud V4 đã nhận job dài; đang chờ WAV hoàn tất…"))
        try:
            if mode == "async":
                audio_bytes = self._synthesize_async(text, voice, key, job_id)
            else:
                audio_bytes = self._synthesize_sync(text, voice, key)
            self._update(job_id, phase="validating", progress_percent=92,
                         progress_indeterminate=True,
                         message="Cloud đã trả WAV; đang kiểm tra nội dung và thông số âm thanh…")
            if not audio_bytes or len(audio_bytes) < 44:
                raise RuntimeError("VieNeu Cloud trả về file âm thanh rỗng hoặc không hoàn chỉnh.")
            output_path.write_bytes(audio_bytes)
            try:
                with wave.open(str(output_path), "rb") as wav:
                    sample_rate = wav.getframerate()
                    frames = wav.getnframes()
                    channels = wav.getnchannels()
            except (wave.Error, EOFError, OSError) as exc:
                raise RuntimeError("VieNeu Cloud không trả về WAV hợp lệ. Hãy thử lại hoặc kiểm tra định dạng API.") from exc
            if frames <= 0 or sample_rate <= 0 or channels <= 0:
                raise RuntimeError("File WAV từ VieNeu Cloud không có dữ liệu âm thanh hợp lệ.")
            self._update(
                job_id,
                status="completed",
                phase="done",
                progress_percent=100,
                progress_indeterminate=False,
                message="Đã tạo xong WAV bằng VieNeu Cloud V4.",
                audio_path=str(output_path),
                audio_bytes=output_path.stat().st_size,
                sample_rate=sample_rate,
                duration_seconds=round(frames / sample_rate, 3),
                channels=channels,
                completed_at=_now(),
                error=None,
            )
        except Exception as exc:  # noqa: BLE001 - relay actionable API errors to the UI
            output_path.unlink(missing_ok=True)
            message = self._error_detail(exc) if isinstance(exc, (HTTPError, URLError)) else (str(exc).strip() or exc.__class__.__name__)
            self._update(job_id, status="failed", phase="failed", progress_percent=100,
                         progress_indeterminate=False, message=message,
                         error={"code": "VIENEU_CLOUD_FAILED", "message": message},
                         completed_at=_now())

    def _synthesize_sync(self, text: str, voice: str, key: str) -> bytes:
        request_body = json.dumps({
            "input": text,
            "voice": voice,
            "response_format": "wav",
            "engine": "v4",
        }, ensure_ascii=False).encode("utf-8")
        request = Request(
            f"{API_BASE}/audio/speech",
            data=request_body,
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "audio/wav, application/octet-stream",
                "Idempotency-Key": str(uuid.uuid4()),
                "User-Agent": "Threads-Research-Desk/1.0",
            },
            method="POST",
        )
        with self.opener(request, timeout=180) as response:
            return response.read()

    def _synthesize_async(self, text: str, voice: str, key: str, job_id: str) -> bytes:
        idempotency_key = str(uuid.uuid4())
        body = json.dumps({"text": text, "voiceId": voice, "engine": "v4"},
                          ensure_ascii=False).encode("utf-8")
        submit_request = Request(
            f"{API_BASE}/tts",
            data=body,
            headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "application/json",
                "Idempotency-Key": idempotency_key,
                "User-Agent": "Threads-Research-Desk/1.0",
            },
            method="POST",
        )
        with self.opener(submit_request, timeout=60) as response:
            submitted = json.loads(response.read().decode("utf-8"))
        if not isinstance(submitted, dict):
            raise RuntimeError("VieNeu Cloud trả về phản hồi job không hợp lệ.")
        provider_job_id = submitted.get("jobId")
        audio_url = submitted.get("audioUrl") if submitted.get("status") == "completed" else None
        if not audio_url:
            if not provider_job_id:
                raise RuntimeError("VieNeu Cloud không trả về jobId cho đoạn thoại dài.")
            event = threading.Event()
            with self._lock:
                self._provider_jobs[str(provider_job_id)] = {
                    "local_job_id": job_id,
                    "key": key,
                    "event": event,
                    "status": "queued",
                    "audio_url": None,
                    "error": None,
                    "next_poll_at": time.monotonic() + self.poll_interval_seconds,
                }
            self._update(job_id, phase="waiting_cloud", progress_percent=20,
                         progress_indeterminate=True, provider_job_id=provider_job_id,
                         message="VieNeu Cloud đang xử lý đoạn thoại dài…")
            self._batch_wakeup.set()
            deadline = time.monotonic() + self.max_wait_seconds
            try:
                while not event.wait(timeout=0.5):
                    if time.monotonic() >= deadline:
                        raise TimeoutError("VieNeu Cloud xử lý quá 30 phút. Bạn có thể tạo lại phân cảnh này.")
                with self._lock:
                    state = self._provider_jobs.get(str(provider_job_id), {})
                    audio_url = state.get("audio_url")
                    error = state.get("error")
                if error:
                    raise RuntimeError(str(error))
                if not audio_url:
                    raise RuntimeError("VieNeu Cloud kết thúc job nhưng không trả về audioUrl.")
            finally:
                with self._lock:
                    self._provider_jobs.pop(str(provider_job_id), None)

        if not isinstance(audio_url, str) or not audio_url.startswith("https://"):
            raise RuntimeError("VieNeu Cloud trả về liên kết WAV không hợp lệ.")
        # audioUrl is a short-lived presigned link. Do not forward the API key to storage.
        download_request = Request(audio_url, headers={"Accept": "audio/wav, application/octet-stream"}, method="GET")
        with self.opener(download_request, timeout=180) as response:
            return response.read()

    def _batch_poll_loop(self) -> None:
        """Poll all outstanding Cloud jobs in batches (up to 50 ids per request)."""
        while not self._poller_stop.is_set():
            self._batch_wakeup.wait(timeout=self.poll_interval_seconds)
            self._batch_wakeup.clear()
            if self._poller_stop.is_set():
                break
            now = time.monotonic()
            grouped: dict[str, list[str]] = {}
            with self._lock:
                for provider_id, state in self._provider_jobs.items():
                    if state.get("status") in {"queued", "running", "processing"} and state.get("next_poll_at", 0) <= now:
                        grouped.setdefault(state["key"], []).append(provider_id)
            for key, provider_ids in grouped.items():
                for offset in range(0, len(provider_ids), 50):
                    batch_ids = provider_ids[offset:offset + 50]
                    self._poll_provider_batch(key, batch_ids)

    def _poll_provider_batch(self, key: str, provider_ids: list[str]) -> None:
        query = urlencode({"ids": ",".join(provider_ids)})
        request = Request(
            f"{API_BASE}/tts?{query}",
            headers={"Authorization": f"Bearer {key}", "Accept": "application/json",
                     "User-Agent": "Threads-Research-Desk/1.0"},
            method="GET",
        )
        try:
            with self.opener(request, timeout=30) as response:
                payload = json.loads(response.read().decode("utf-8"))
            if not isinstance(payload, dict):
                raise ValueError("Phản hồi batch polling không phải JSON object.")
            returned = payload.get("jobs", [])
            if not isinstance(returned, list):
                raise ValueError("VieNeu Cloud trả về jobs không hợp lệ.")
            by_id = {str(item.get("jobId")): item for item in returned if isinstance(item, dict) and item.get("jobId")}
            missing = {str(item) for item in payload.get("missing", [])}
            next_poll_at = time.monotonic() + self.poll_interval_seconds
            with self._lock:
                for provider_id in provider_ids:
                    state = self._provider_jobs.get(provider_id)
                    if not state:
                        continue
                    item = by_id.get(provider_id)
                    if item is None:
                        if provider_id in missing:
                            state["status"] = "failed"
                            state["error"] = "VieNeu Cloud không tìm thấy job đã gửi."
                            state["event"].set()
                        else:
                            state["next_poll_at"] = next_poll_at
                        continue
                    status = str(item.get("status") or "queued").lower()
                    state["status"] = status
                    if status == "completed":
                        state["audio_url"] = item.get("audioUrl")
                        if not state["audio_url"]:
                            state["error"] = "VieNeu Cloud báo hoàn tất nhưng thiếu audioUrl."
                        state["event"].set()
                    elif status in {"failed", "error"}:
                        state["error"] = str(item.get("error") or "VieNeu Cloud không tạo được đoạn WAV này.")
                        state["event"].set()
                    else:
                        state["next_poll_at"] = next_poll_at
                        queue_position = item.get("queuePosition")
                        estimated = item.get("estimatedWaitSeconds")
                        detail = "VieNeu Cloud đang xử lý đoạn thoại dài…"
                        if queue_position is not None:
                            detail += f" Vị trí hàng đợi: {queue_position}."
                        if estimated is not None:
                            detail += f" Ước tính chờ: {estimated}s."
                        self._update(state["local_job_id"], phase="waiting_cloud", message=detail)
        except HTTPError as exc:
            message = self._error_detail(exc)
            terminal = 400 <= exc.code < 500
            self._schedule_poll_retry(provider_ids, message, terminal=terminal)
        except (URLError, TimeoutError, OSError, ValueError) as exc:
            self._schedule_poll_retry(provider_ids, self._error_detail(exc), terminal=False)

    def _schedule_poll_retry(self, provider_ids: list[str], message: str, *, terminal: bool) -> None:
        next_poll_at = time.monotonic() + self.poll_interval_seconds
        with self._lock:
            for provider_id in provider_ids:
                state = self._provider_jobs.get(provider_id)
                if not state:
                    continue
                if terminal:
                    state["status"] = "failed"
                    state["error"] = message
                    state["event"].set()
                else:
                    state["next_poll_at"] = next_poll_at
                    self._update(state["local_job_id"], phase="waiting_cloud",
                                 message=f"Đang chờ VieNeu Cloud phản hồi lại: {message}")
    @staticmethod
    def _error_detail(exc: Exception) -> str:
        if isinstance(exc, HTTPError):
            try:
                body = json.loads(exc.read().decode("utf-8"))
                error = body.get("error", body)
                if isinstance(error, dict):
                    code = error.get("code")
                    message = error.get("message")
                    if isinstance(message, list):
                        message = "; ".join(str(item) for item in message)
                    return f"HTTP {exc.code} {code or ''}: {message or 'API báo lỗi'}".strip()
                message = body.get("message")
                if isinstance(message, list):
                    message = "; ".join(str(item) for item in message)
                if isinstance(message, str) and message.strip():
                    return f"HTTP {exc.code}: {message.strip()}"
            except Exception:
                pass
            return f"HTTP {exc.code}"
        return str(exc) or exc.__class__.__name__

    def _update(self, job_id: str, **changes: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                job.update(changes)

    def _prune_locked(self) -> None:
        cutoff = time.time() - 24 * 60 * 60
        for job_id, job in list(self._jobs.items()):
            if job.get("created_epoch", 0) < cutoff:
                path = job.get("audio_path")
                if path:
                    Path(path).unlink(missing_ok=True)
                self._jobs.pop(job_id, None)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job:
                return None
            return {key: value for key, value in job.items()
                    if key not in {"created_epoch", "audio_path"}}

    def audio_path_for(self, job_id: str) -> Path | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job.get("status") != "completed" or not job.get("audio_path"):
                return None
            path = Path(job["audio_path"]).resolve()
        try:
            path.relative_to(self.output_dir)
        except ValueError:
            return None
        return path if path.is_file() else None

    def close(self) -> None:
        self._poller_stop.set()
        self._batch_wakeup.set()
        self._executor.shutdown(wait=False, cancel_futures=True)
