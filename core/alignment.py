"""Word-level Vietnamese speech alignment for karaoke captions.

Uses faster-whisper's word timestamps on the generated WAV, then maps the
recognized timings back onto the exact, user-edited script. Any unmatched
words are interpolated between surrounding recognized anchors and reported
in the alignment quality metadata instead of being presented as exact.
"""
from __future__ import annotations

import difflib
import os
import re
import secrets
import threading
import time
import unicodedata
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Callable


def _norm_token(value: str) -> str:
    value = unicodedata.normalize("NFC", str(value or "")).casefold()
    return "".join(ch for ch in value if ch.isalnum())


def _script_tokens(text: str) -> list[str]:
    # Vietnamese syllable/space-separated tokens are the visible karaoke units.
    return re.findall(r"\S+", text or "")


def _audio_duration(path: str | Path) -> float:
    try:
        with wave.open(str(path), "rb") as source:
            return source.getnframes() / float(source.getframerate())
    except (wave.Error, EOFError, OSError, ZeroDivisionError):
        return 0.0


def map_word_times_to_script(
    text: str,
    recognized_words: list[dict[str, Any]],
    duration: float,
) -> dict[str, Any]:
    """Map ASR word timestamps onto the exact script tokens.

    Exact/fuzzy sequence matches retain the recognizer timestamps. Inserted,
    substituted or omitted words receive an interpolated range and are marked
    ``matched=False`` so the UI can disclose timing uncertainty.
    """
    target = _script_tokens(text)
    source = [str(item.get("text") or "").strip() for item in recognized_words]
    target_norm = [_norm_token(item) for item in target]
    source_norm = [_norm_token(item) for item in source]
    matcher = difflib.SequenceMatcher(None, target_norm, source_norm, autojunk=False)
    timings: list[dict[str, Any] | None] = [None] * len(target)
    matched_count = 0

    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            for target_index, source_index in zip(range(i1, i2), range(j1, j2)):
                item = recognized_words[source_index]
                start = max(0.0, float(item.get("start", 0.0) or 0.0))
                end = max(start + 0.025, float(item.get("end", start + 0.05) or start + 0.05))
                timings[target_index] = {"start": start, "end": end, "matched": True}
                matched_count += 1

    # Fill non-matching target tokens using the nearest known audio anchors.
    for index, timing in enumerate(timings):
        if timing is not None:
            continue
        left_index = index - 1
        while left_index >= 0 and timings[left_index] is None:
            left_index -= 1
        right_index = index + 1
        while right_index < len(timings) and timings[right_index] is None:
            right_index += 1
        left_time = timings[left_index]["end"] if left_index >= 0 else 0.0
        right_time = timings[right_index]["start"] if right_index < len(timings) else max(duration, left_time + 0.1)
        pending = list(range(left_index + 1, right_index))
        weights = [max(1, len(target[item].strip(".,!?;:()[]{}\"'“”‘’"))) for item in pending]
        total_weight = sum(weights) or len(pending) or 1
        cursor = left_time
        for pending_index, weight in zip(pending, weights):
            span = max(0.025, right_time - left_time) * (weight / total_weight)
            timings[pending_index] = {
                "start": cursor,
                "end": cursor + span,
                "matched": False,
            }
            cursor += span

    # If ASR failed to return any usable words, keep the video usable but
    # explicitly mark all timestamps as estimated.
    if target and not any(timings):
        weights = [max(1, len(token)) for token in target]
        total = sum(weights)
        cursor = 0.0
        for index, weight in enumerate(weights):
            span = max(0.025, duration) * weight / total
            timings[index] = {"start": cursor, "end": cursor + span, "matched": False}
            cursor += span

    words = []
    previous_start = 0.0
    for index, token in enumerate(target):
        timing = timings[index] or {"start": previous_start, "end": previous_start + 0.05, "matched": False}
        start = max(previous_start, min(float(timing["start"]), max(duration, 0.05)))
        end = max(start + 0.025, min(float(timing["end"]), max(duration, start + 0.025)))
        words.append({
            "index": index,
            "text": token,
            "start": round(start, 3),
            "end": round(end, 3),
            "matched": bool(timing["matched"]),
        })
        previous_start = start

    ratio = (matched_count / len(target)) if target else 1.0
    warning = None
    if ratio < 0.90:
        warning = (
            f"Whisper khớp trực tiếp {matched_count}/{len(target)} đơn vị chữ. "
            "Các từ còn lại được nội suy thời gian; hãy nghe và kiểm tra lại đoạn này."
        )
    return {
        "words": words,
        "duration_seconds": round(max(duration, 0.0), 3),
        "matched_words": matched_count,
        "total_words": len(target),
        "alignment_ratio": round(ratio, 3),
        "alignment_method": "faster-whisper-word-timestamps",
        "warning": warning,
    }


def map_recognized_word_times(
    recognized_words: list[dict[str, Any]],
    duration: float,
) -> dict[str, Any]:
    """Build word-level Karaoke timings directly from ASR, without a script."""
    words = []
    for item in recognized_words:
        token = str(item.get("text") or "").strip()
        if not token:
            continue
        start = max(0.0, float(item.get("start", 0.0) or 0.0))
        end = max(start + 0.025, float(item.get("end", start + 0.05) or start + 0.05))
        words.append({
            "index": len(words),
            "text": token,
            "start": round(start, 3),
            "end": round(end, 3),
            "matched": True,
        })
    return {
        "words": words,
        "duration_seconds": round(max(duration, 0.0), 3),
        "matched_words": len(words),
        "total_words": len(words),
        "alignment_ratio": 1.0 if words else 0.0,
        "alignment_method": "faster-whisper-asr",
        "warning": None if words else (
            "Không nhận diện được lời nói trong file âm thanh. Video vẫn có thể xuất, "
            "nhưng không có chữ Karaoke để tô sáng."
        ),
    }


class WordAlignmentService:
    """Background word aligner with one reusable CPU Whisper model."""

    def __init__(
        self,
        model_dir: str | Path,
        model_size: str = "small",
        aligner_fn: Callable[[str, str], dict[str, Any]] | None = None,
    ) -> None:
        self.model_dir = Path(model_dir).resolve()
        self.model_dir.mkdir(parents=True, exist_ok=True)
        self.model_size = model_size
        self.aligner_fn = aligner_fn
        self.executor = ThreadPoolExecutor(max_workers=1, thread_name_prefix="word-alignment")
        self.lock = threading.RLock()
        self.jobs: dict[str, dict[str, Any]] = {}
        self.model: Any | None = None

    def submit(self, audio_path: str | Path, text: str = "", *, delete_after: bool = False) -> str:
        job_id = secrets.token_urlsafe(14)
        with self.lock:
            self.jobs[job_id] = {
                "id": job_id,
                "status": "queued",
                "phase": "queued",
                "progress_percent": 0,
                "progress_indeterminate": False,
                "message": "Đang chờ căn thời gian từng từ.",
                "created_epoch": time.time(),
                "result": None,
                "error": None,
            }
        self.executor.submit(self._run, job_id, str(audio_path), text, delete_after)
        return job_id

    def _load_model(self):
        if self.model is not None:
            return self.model
        try:
            from faster_whisper import WhisperModel
        except ImportError as exc:
            raise RuntimeError(
                "Môi trường hiện tại chưa có faster-whisper. Video vẫn có thể xuất không kèm tô sáng Karaoke; "
                "hãy khôi phục gói đã có trong môi trường Windows nếu muốn bật nhận diện lời nói. Ứng dụng không tự cài thêm."
            ) from exc
        self.model = WhisperModel(
            self.model_size,
            device="cpu",
            compute_type="int8",
            cpu_threads=max(1, (os.cpu_count() or 2) - 1),
            download_root=str(self.model_dir),
        )
        return self.model

    def _align(self, audio_path: str, text: str) -> dict[str, Any]:
        if self.aligner_fn is not None:
            return self.aligner_fn(audio_path, text)
        model = self._load_model()
        segments, info = model.transcribe(
            audio_path,
            language="vi",
            task="transcribe",
            beam_size=3,
            word_timestamps=True,
            vad_filter=True,
            condition_on_previous_text=False,
        )
        recognized: list[dict[str, Any]] = []
        for segment in segments:
            for word in (getattr(segment, "words", None) or []):
                recognized.append({
                    "text": getattr(word, "word", ""),
                    "start": getattr(word, "start", 0.0),
                    "end": getattr(word, "end", 0.0),
                })
        duration = _audio_duration(audio_path) or float(getattr(info, "duration", 0.0) or 0.0)
        if not str(text or "").strip():
            return map_recognized_word_times(recognized, duration)
        return map_word_times_to_script(text, recognized, duration)

    def _run(self, job_id: str, audio_path: str, text: str, delete_after: bool = False) -> None:
        self._update(job_id, status="running", phase="loading_model", progress_percent=10,
                     progress_indeterminate=True,
                     message="Đang nạp Whisper và chuẩn bị căn thời gian từng từ.")
        try:
            self._update(job_id, phase="transcribing", progress_percent=35, progress_indeterminate=True,
                         message="Đang nhận diện tiếng Việt và dò mốc thời gian trong WAV…")
            result = self._align(audio_path, text)
            self._update(job_id, status="completed", phase="done", progress_percent=100,
                         progress_indeterminate=False,
                         message="Đã nhận diện lời nói và lấy mốc thời gian từng từ từ âm thanh.",
                         result=result, completed_at=time.time(), error=None)
        except Exception as exc:  # noqa: BLE001 - expose actionable local diagnostics
            message = str(exc).strip() or exc.__class__.__name__
            self._update(job_id, status="failed", phase="failed", progress_percent=100,
                         progress_indeterminate=False, message=message,
                         error={"code": "WORD_ALIGNMENT_FAILED", "message": message})
        finally:
            if delete_after:
                try:
                    Path(audio_path).unlink(missing_ok=True)
                except OSError:
                    pass

    def _update(self, job_id: str, **changes: Any) -> None:
        with self.lock:
            if job_id in self.jobs:
                self.jobs[job_id].update(changes)

    def get(self, job_id: str) -> dict[str, Any] | None:
        with self.lock:
            job = self.jobs.get(job_id)
            if job is None:
                return None
            return {key: value for key, value in job.items() if key != "created_epoch"}
