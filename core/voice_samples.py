"""Local voice-reference audio validation and preparation."""
from __future__ import annotations

import shutil
import subprocess
from pathlib import Path


def _select_speech_window(mono, sample_rate: int, target_frames: int, *, hop_seconds: float = 0.02) -> tuple[int, float]:
    """Choose a continuous, speech-dense excerpt instead of simply the loudest window.

    The selector is intentionally dependency-light (NumPy only): frame RMS is
    used as a conservative speech-activity proxy, short gaps are tolerated,
    long pauses and clipping are penalized, and a little activity at both edges
    is preferred so the reference is less likely to begin/end mid-phoneme.
    """
    import numpy as np

    total = int(mono.size)
    if total <= target_frames:
        return 0, 1.0

    frame = max(1, int(round(sample_rate * hop_seconds)))
    count = total // frame
    if count < 1:
        return 0, 0.0
    framed = mono[:count * frame].reshape(count, frame).astype(np.float64, copy=False)
    rms = np.sqrt(np.mean(framed * framed, axis=1))
    peak = np.max(np.abs(framed), axis=1)

    # A robust threshold that works with both leading silence and continuous
    # synthesized speech. Keep it below typical speech RMS when there is no
    # actual silence in the recording.
    low_noise = float(np.quantile(rms, 0.10))
    median = float(np.quantile(rms, 0.50))
    threshold = max(0.0025, min(low_noise * 2.8, median * 0.32))
    active = rms >= threshold

    # Bridge tiny consonant gaps (< ~80 ms) without hiding genuine pauses.
    for offset in (1, 2):
        if active.size > offset * 2:
            middle = (~active[offset:-offset]) & active[:-2 * offset] & active[2 * offset:]
            active[offset:-offset] |= middle

    frames_per_window = max(1, int(round(target_frames / frame)))
    step_frames = max(1, int(round(0.25 * sample_rate / frame)))
    best_start = 0
    best_score = float("-inf")
    best_activity = 0.0
    for start in range(0, max(1, count - frames_per_window + 1), step_frames):
        end = min(count, start + frames_per_window)
        a = active[start:end]
        r = rms[start:end]
        p = peak[start:end]
        if not a.size:
            continue
        activity = float(np.mean(a))
        window_rms = float(np.sqrt(np.mean(r * r)))
        clip_ratio = float(np.mean(p >= 0.995))
        # Longest silent run in the candidate window.
        silent = ~a
        padded = np.concatenate(([False], silent, [False]))
        changes = np.diff(padded.astype(np.int8))
        run_starts = np.where(changes == 1)[0]
        run_ends = np.where(changes == -1)[0]
        longest_silence = float(np.max(run_ends - run_starts) * frame / sample_rate) if len(run_starts) else 0.0
        edge_count = min(10, max(1, len(a) // 5))
        edge_activity = (float(np.mean(a[:edge_count])) + float(np.mean(a[-edge_count:]))) / 2
        # Favor dense speech and reasonable level; penalize gaps and clipped
        # samples. This is a ranking heuristic, not a claim of ASR accuracy.
        level_score = min(window_rms / 0.12, 1.0)
        silence_penalty = min(longest_silence / 0.9, 1.0)
        score = (activity * 0.78 + edge_activity * 0.12 + level_score * 0.10
                 - silence_penalty * 0.18 - clip_ratio * 4.0)
        if score > best_score:
            best_score = score
            best_start = start * frame
            best_activity = activity

    return min(best_start, total - target_frames), float(max(0.0, min(1.0, best_activity)))


def prepare_voice_reference(
    source_path: str | Path,
    destination_path: str | Path,
    *,
    max_source_seconds: float = 300.0,
    reference_seconds: float = 8.0,
    return_details: bool = False,
):
    """Decode and prepare a clean, speech-dense mono WAV excerpt for VieNeu v3.

    Long samples up to five minutes are accepted. VieNeu v3 Turbo uses a 3–8 s
    reference, so this helper automatically selects a speech-dense window,
    avoids long pauses/clipped frames, and preserves the source sample rate.
    MP3/M4A/AAC/WEBM may be decoded through FFmpeg when SoundFile cannot read
    them directly. No loudness normalization or denoising is applied here.
    """
    try:
        import numpy as np
        import soundfile as sf
    except ImportError as exc:  # pragma: no cover - runtime dependency guard
        raise RuntimeError("Môi trường Local TTS thiếu numpy hoặc soundfile.") from exc

    source = Path(source_path)
    destination = Path(destination_path)
    decoded_path = source
    converted_path = destination.with_name(destination.stem + "-converted.wav")
    try:
        try:
            audio, sample_rate = sf.read(str(decoded_path), dtype="float32", always_2d=True)
        except Exception as decode_error:
            ffmpeg = shutil.which("ffmpeg")
            if not ffmpeg:
                raise ValueError(
                    "Không đọc được file mẫu. Hãy dùng WAV/FLAC/OGG; với MP3/M4A/AAC/WEBM cần có FFmpeg trong PATH."
                ) from decode_error
            completed = subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
                 "-vn", "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(converted_path)],
                capture_output=True, text=True, timeout=90, check=False,
            )
            if completed.returncode != 0 or not converted_path.is_file():
                detail = (completed.stderr or "").strip().splitlines()
                raise ValueError("Không giải mã được file âm thanh" + (f": {detail[-1][:180]}" if detail else "."))
            decoded_path = converted_path
            audio, sample_rate = sf.read(str(decoded_path), dtype="float32", always_2d=True)

        if audio.ndim != 2 or audio.shape[0] <= 0 or audio.shape[1] <= 0 or int(sample_rate) < 8000:
            raise ValueError("File mẫu không có dữ liệu âm thanh hợp lệ hoặc sample rate dưới 8 kHz.")
        source_duration = float(audio.shape[0]) / float(sample_rate)
        if source_duration < 3.0:
            raise ValueError(f"Mẫu giọng chỉ dài {source_duration:.1f} giây; cần ít nhất 3 giây.")
        if source_duration > max_source_seconds:
            raise ValueError(f"Mẫu giọng tối đa {max_source_seconds / 60:.0f} phút. Hãy cắt đoạn nói sạch trước khi tải lên.")

        mono = np.mean(audio, axis=1, dtype=np.float32) if audio.shape[1] > 1 else audio[:, 0]
        if not np.isfinite(mono).all():
            mono = np.nan_to_num(mono, nan=0.0, posinf=0.0, neginf=0.0)
        peak = float(np.max(np.abs(mono))) if mono.size else 0.0
        rms_total = float(np.sqrt(np.mean(np.square(mono, dtype=np.float64)))) if mono.size else 0.0
        if peak < 0.003 or rms_total < 0.0005:
            raise ValueError("Mẫu gần như im lặng. Hãy chọn đoạn có tiếng nói rõ, không có nhạc lấn át.")

        target_frames = min(mono.size, max(1, int(round(reference_seconds * sample_rate))))
        start_frame, activity_score = _select_speech_window(mono, int(sample_rate), target_frames)
        excerpt = mono[start_frame:start_frame + target_frames]
        if excerpt.size < int(sample_rate * 3):
            raise ValueError("Không tìm được đoạn giọng liên tục tối thiểu 3 giây trong file mẫu.")
        destination.parent.mkdir(parents=True, exist_ok=True)
        sf.write(str(destination), excerpt, int(sample_rate), format="WAV", subtype="PCM_16")
        excerpt_duration = float(excerpt.size) / float(sample_rate)
        if return_details:
            return {
                "source_duration_seconds": source_duration,
                "reference_duration_seconds": excerpt_duration,
                "reference_start_seconds": float(start_frame) / float(sample_rate),
                "speech_activity": activity_score,
                "sample_rate": int(sample_rate),
                "channels": 1,
                "peak": peak,
                "rms": rms_total,
            }
        return source_duration, excerpt_duration
    except subprocess.TimeoutExpired as exc:
        raise ValueError("Chuyển đổi mẫu giọng quá 90 giây. Hãy dùng WAV mono để tải nhanh hơn.") from exc
    finally:
        converted_path.unlink(missing_ok=True)
