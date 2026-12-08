"""Lazy VieNeu-TTS v3 Turbo integration with SDK hardware auto-selection.

Production SDK calls remain isolated in child processes because this project
previously observed a native Windows access violation in the ONNX stack. The
SDK's default constructor selects CUDA when its compatible PyTorch/CUDA stack
is installed; otherwise it falls back to the torch-free ONNX CPU path.
"""
from __future__ import annotations

import importlib
import importlib.metadata
import inspect
import json
import multiprocessing
import os
import platform
from queue import Empty
import sys
from importlib.util import find_spec
import secrets
import threading
import time
import wave
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable


DEFAULT_VOICE = "Hải Đăng"
MAX_TEXT_CHARS = 3000
JOB_TTL_SECONDS = 24 * 60 * 60

# VieNeu v3 Turbo documents higher sampling temperature as more expressive,
# with a stability trade-off. Keep two selectable, conservative profiles.
TTS_PROSODY_PRESETS: dict[str, dict[str, Any]] = {
    # Balanced expressive mode: slightly more variation than the SDK default,
    # while keeping enough context in each chunk for connected Vietnamese phrasing.
    "expressive": {
        "temperature": 0.84, "top_k": 30, "top_p": 0.95,
        "max_chars": 224, "repetition_penalty": 1.2,
    },
    "natural": {
        "temperature": 0.8, "top_k": 25, "top_p": 0.95,
        "max_chars": 256, "repetition_penalty": 1.2,
    },
}


def prepare_local_clone_text(text: str) -> str:
    """Lightly prepare clone narration without rewriting its wording.

    VieNeu v3 Turbo derives phrase boundaries and silences from punctuation.
    Keep the user's sentence structure intact, clean spaces before punctuation,
    and add a full stop only where a paragraph otherwise ends without a terminal
    mark. This avoids a flat trailing cadence on scraped text without inventing
    pauses or changing the meaning of the script.
    """
    import re
    import unicodedata

    value = unicodedata.normalize("NFC", str(text or "")).replace("\r\n", "\n").replace("\r", "\n")
    value = re.sub(r"[ \t]+([,.;:!?…])", r"\1", value)
    parts = re.split(r"(\n+)", value)
    closers = '"\'”’»)]}'
    for index in range(0, len(parts), 2):
        paragraph = parts[index]
        right_trimmed = paragraph.rstrip()
        if not right_trimmed:
            continue
        suffix_start = len(right_trimmed)
        while suffix_start and right_trimmed[suffix_start - 1] in closers:
            suffix_start -= 1
        body = right_trimmed[:suffix_start].rstrip()
        suffix = right_trimmed[suffix_start:]
        if not body or body[-1] in ".!?…":
            parts[index] = right_trimmed + paragraph[len(right_trimmed):]
            continue
        if body[-1] in ",;:":
            body = body[:-1].rstrip()
        if body and (body[-1].isalnum() or body[-1] in ")]}"):
            updated = body + "." + suffix
            parts[index] = updated + paragraph[len(right_trimmed):]
        else:
            parts[index] = right_trimmed + paragraph[len(right_trimmed):]
    return "".join(parts).strip()


def _prosody_options(preset: str | None) -> dict[str, Any]:
    key = str(preset or "expressive").strip().lower()
    return dict(TTS_PROSODY_PRESETS.get(key, TTS_PROSODY_PRESETS["expressive"]))


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _write_diagnostic(trace_path: str | None, phase: str, **details: Any) -> None:
    """Append a durable progress marker before entering native SDK code."""
    if not trace_path:
        return
    try:
        record = {
            "time": _utc_now(),
            "phase": phase,
            "pid": os.getpid(),
            **details,
        }
        path = Path(trace_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as stream:
            stream.write(json.dumps(record, ensure_ascii=False, default=str) + "\n")
            stream.flush()
            try:
                os.fsync(stream.fileno())
            except OSError:
                pass
    except Exception:
        # Diagnostics must never prevent the actual TTS task from running.
        pass


def _instrument_onnxruntime(ort_module: Any, trace_path: str | None) -> None:
    """Record the exact ONNX graph whose native session is being created."""
    session_class = getattr(ort_module, "InferenceSession", None)
    original_init = getattr(session_class, "__init__", None)
    if original_init is None or getattr(session_class, "_vieneu_trace_wrapper", False):
        return

    def traced_init(self, path_or_bytes, *args, **kwargs):
        model_ref = str(path_or_bytes)
        model_name = Path(model_ref).name if not model_ref.startswith("b'") else "<model-bytes>"
        providers = kwargs.get("providers")
        _write_diagnostic(
            trace_path,
            "onnx_session_init_started",
            model=model_name,
            model_ref=model_ref[:500],
            requested_providers=providers,
        )
        try:
            original_init(self, path_or_bytes, *args, **kwargs)
        except BaseException as exc:
            _write_diagnostic(
                trace_path,
                "onnx_session_init_python_exception",
                model=model_name,
                exception_type=type(exc).__name__,
                error=str(exc),
            )
            raise
        _write_diagnostic(trace_path, "onnx_session_init_completed", model=model_name)

    session_class.__init__ = traced_init
    session_class._vieneu_trace_wrapper = True



def _child_vieneu_task(
    action: str,
    output_path: str | None,
    text: str | None,
    voice: str | None,
    result_queue,
    trace_path: str | None = None,
) -> None:
    """Run SDK code in a child process so native crashes do not kill Flask."""
    _write_diagnostic(
        trace_path,
        "child_started",
        action=action,
        python=sys.version,
        executable=sys.executable,
        platform=platform.platform(),
        machine=platform.machine(),
        processor=platform.processor(),
    )
    try:
        _write_diagnostic(trace_path, "import_vieneu_started")
        module = importlib.import_module("vieneu")
        try:
            vieneu_version = importlib.metadata.version("vieneu")
        except Exception:
            vieneu_version = getattr(module, "__version__", "unknown")
        _write_diagnostic(
            trace_path,
            "import_vieneu_completed",
            vieneu_version=vieneu_version,
            module_file=getattr(module, "__file__", None),
        )

        # Separate a failure while loading the Python wrapper from a failure
        # while loading ONNX Runtime's native DLLs.
        _write_diagnostic(trace_path, "import_onnxruntime_started")
        ort = importlib.import_module("onnxruntime")
        _write_diagnostic(
            trace_path,
            "import_onnxruntime_completed",
            onnxruntime_version=getattr(ort, "__version__", "unknown"),
            providers=ort.get_available_providers(),
        )
        _instrument_onnxruntime(ort, trace_path)

        factory = getattr(module, "Vieneu", None)
        if factory is None:
            raise RuntimeError("Gói vieneu không có API Vieneu.")
        _write_diagnostic(
            trace_path,
            "engine_constructor_started",
            backend="sdk-auto",
            device="auto",
            precision="sdk-default",
        )
        # VieNeu v3 Turbo's default constructor selects its PyTorch/CUDA path
        # when a compatible CUDA stack is available, otherwise ONNX CPU.
        engine = factory()
        runtime = {
            "backend": str(getattr(engine, "backend", "auto-select")),
            "device": str(getattr(engine, "device", "auto-select")),
            "precision": str(getattr(engine, "precision", "sdk-default")),
        }
        _write_diagnostic(
            trace_path,
            "engine_constructor_completed",
            engine_class=f"{type(engine).__module__}.{type(engine).__name__}",
            **runtime,
        )

        _write_diagnostic(trace_path, "list_voices_started")
        voices = VieNeuTTSService._normalize_voices(engine.list_preset_voices())
        _write_diagnostic(trace_path, "list_voices_completed", voice_count=len(voices))
        if action == "probe":
            result_queue.put({"ok": True, "voices": voices, "runtime": runtime})
            return
        selected = next((v for v in voices if v["id"] == voice or v["label"].casefold() == str(voice).casefold()), None)
        if selected is None:
            raise ValueError(f"Giọng đọc '{voice}' không có trong danh sách VieNeu-TTS.")

        _write_diagnostic(trace_path, "inference_started", text_chars=len(text or ""), voice_id=selected["id"])
        audio = engine.infer(text=text, voice=selected["id"])
        _write_diagnostic(trace_path, "inference_completed", audio_type=type(audio).__name__)
        _write_diagnostic(trace_path, "save_wav_started", output_path=output_path)
        engine.save(audio, output_path)
        wav_size = Path(output_path).stat().st_size if output_path and Path(output_path).is_file() else 0
        _write_diagnostic(trace_path, "save_wav_completed", output_bytes=wav_size)
        result_queue.put({"ok": True, "voice": selected})
    except BaseException as exc:
        _write_diagnostic(
            trace_path,
            "python_exception",
            exception_type=type(exc).__name__,
            error=str(exc),
        )
        try:
            result_queue.put({"ok": False, "error": f"{type(exc).__name__}: {exc}"})
        except Exception:
            pass


def _last_diagnostic_phase(trace_path: str | None) -> str:
    if not trace_path:
        return "không có log"
    try:
        lines = Path(trace_path).read_text(encoding="utf-8").splitlines()
        if not lines:
            return "không ghi được dấu mốc đầu tiên"
        latest = json.loads(lines[-1])
        phase = str(latest.get("phase", "unknown"))
        context = []
        if latest.get("model"):
            context.append(f"model={latest['model']}")
        if latest.get("onnxruntime_version"):
            context.append(f"onnxruntime={latest['onnxruntime_version']}")
        if latest.get("vieneu_version"):
            context.append(f"vieneu={latest['vieneu_version']}")
        if latest.get("error"):
            context.append(f"error={latest['error']}")
        return f"{phase} ({'; '.join(context)})" if context else phase
    except Exception:
        return "không đọc được log chẩn đoán"


def _run_isolated(
    action: str,
    output_path: str | None = None,
    text: str | None = None,
    voice: str | None = None,
    timeout: float = 900,
    trace_path: str | None = None,
) -> dict[str, Any]:
    """Spawn an isolated process and record the last completed native-load step."""
    if trace_path:
        try:
            Path(trace_path).parent.mkdir(parents=True, exist_ok=True)
            Path(trace_path).write_text("", encoding="utf-8")
        except OSError:
            trace_path = None
    ctx = multiprocessing.get_context("spawn")
    queue = ctx.Queue()
    process = ctx.Process(
        target=_child_vieneu_task,
        args=(action, output_path, text, voice, queue, trace_path),
        daemon=False,
    )
    process.start()
    process.join(timeout)
    if process.is_alive():
        process.terminate()
        process.join(10)
        phase = _last_diagnostic_phase(trace_path)
        raise RuntimeError(
            f"VieNeu-TTS quá thời gian ở bước '{phase}'. Flask vẫn hoạt động; "
            f"log: {trace_path or 'không có'}"
        )
    try:
        result = queue.get(timeout=2)
    except Exception:
        phase = _last_diagnostic_phase(trace_path)
        raise RuntimeError(
            f"Tiến trình VieNeu-TTS bị crash (exit code {process.exitcode}) tại/ sau bước "
            f"'{phase}'. Flask vẫn được giữ an toàn. Log chẩn đoán: "
            f"{trace_path or 'không có'}"
        )
    finally:
        try:
            queue.close()
            queue.join_thread()
        except Exception:
            pass
    if not result.get("ok"):
        phase = _last_diagnostic_phase(trace_path)
        raise RuntimeError(
            f"{result.get('error', 'VieNeu-TTS child process failed')} "
            f"(bước: {phase}; log: {trace_path or 'không có'})"
        )
    return result


def _persistent_vieneu_worker(request_queue, response_queue, trace_path: str | None = None) -> None:
    """Keep the native TTS engine in one crash-isolated, reusable process.

    GPU requests use VieNeu's streaming scheduler, which supports concurrent
    calls from multiple threads while sharing the same model/CUDA graph. The
    ONNX CPU path deliberately stays single-worker to avoid oversubscribing
    CPU/RAM and because FP32 CPU inference is not multi-stream capable.
    """
    engine = None
    synth_pool: ThreadPoolExecutor | None = None
    try:
        _write_diagnostic(trace_path, "persistent_worker_started", python=sys.version, platform=platform.platform())
        module = importlib.import_module("vieneu")
        try:
            vieneu_version = importlib.metadata.version("vieneu")
        except Exception:
            vieneu_version = getattr(module, "__version__", "unknown")
        ort = importlib.import_module("onnxruntime")
        _instrument_onnxruntime(ort, trace_path)
        factory = getattr(module, "Vieneu", None)
        if factory is None:
            raise RuntimeError("Gói vieneu không có API Vieneu.")
        _write_diagnostic(trace_path, "persistent_engine_loading_started", vieneu_version=vieneu_version)
        cuda_available = False
        try:
            torch = importlib.import_module("torch")
            cuda_available = bool(torch.cuda.is_available())
        except Exception:
            cuda_available = False
        try:
            configured_streams = int(os.environ.get("VIENEU_TTS_GPU_STREAMS", "4"))
        except (TypeError, ValueError):
            configured_streams = 4
        max_streams = max(1, min(16, configured_streams)) if cuda_available else 1
        factory_kwargs: dict[str, Any] = {}
        if cuda_available:
            try:
                signature = inspect.signature(factory)
                accepts_kwargs = any(
                    parameter.kind == inspect.Parameter.VAR_KEYWORD
                    for parameter in signature.parameters.values()
                )
                if "max_streams" in signature.parameters or accepts_kwargs:
                    factory_kwargs["max_streams"] = max_streams
            except (TypeError, ValueError):
                # Older SDK builds may not expose an inspectable signature;
                # the default constructor still uses its built-in scheduler.
                pass
        engine = factory(**factory_kwargs)
        actual_backend = str(getattr(engine, "backend", "auto-select"))
        inner_engine = getattr(engine, "engine", None)
        inner_device = getattr(inner_engine, "device", None)
        inner_device_type = str(getattr(inner_device, "type", inner_device or "")).casefold()
        gpu_selected = (
            actual_backend.casefold() in {"pytorch", "cuda", "pytorch-cuda"}
            or "cuda" in inner_device_type
        )
        max_streams = max_streams if gpu_selected else 1
        try:
            max_streams = max(1, min(16, int(getattr(engine, "max_streams", max_streams)))) if gpu_selected else 1
        except (TypeError, ValueError):
            max_streams = max(1, min(16, max_streams)) if gpu_selected else 1
        runtime = {
            "backend": "pytorch-cuda" if gpu_selected else "onnx-cpu",
            "device": "cuda" if gpu_selected else "cpu",
            "precision": str(getattr(engine, "precision", "sdk-default")),
            "max_streams": str(max_streams),
        }
        voices = VieNeuTTSService._normalize_voices(engine.list_preset_voices())
        _write_diagnostic(trace_path, "persistent_engine_ready", voice_count=len(voices), **runtime)
        response_queue.put({"type": "ready", "ok": True, "voices": voices, "runtime": runtime})
    except BaseException as exc:  # native crashes still terminate only this child
        _write_diagnostic(trace_path, "persistent_worker_init_failed", exception_type=type(exc).__name__, error=str(exc))
        try:
            response_queue.put({"type": "init_error", "ok": False, "error": f"{type(exc).__name__}: {exc}"})
        except Exception:
            pass
        return

    def run_synthesis(command: dict[str, Any]) -> None:
        request_id = command.get("request_id")
        output_path = command.get("output_path")
        text = command.get("text") or ""
        voice = command.get("voice") or ""
        ref_audio_path = command.get("ref_audio_path")
        ref_denoise = bool(command.get("ref_denoise", True))
        voice_label = command.get("voice_label") or voice
        prosody_options = _prosody_options(command.get("prosody_preset"))
        try:
            if ref_audio_path:
                # VieNeu v3 Turbo supports local zero-shot cloning directly
                # through infer(ref_audio=...). The SDK caches enrolled reference
                # embeddings by file content, so repeated scenes reuse the profile.
                selected = {"id": voice, "label": voice_label, "is_clone": True}
                inference_kwargs = {
                    "text": text, "ref_audio": ref_audio_path,
                    "denoise": ref_denoise, "use_ref_codes": True,
                    **prosody_options,
                }
            else:
                selected = next((v for v in voices if v["id"] == voice or v["label"].casefold() == str(voice).casefold()), None)
                if selected is None:
                    raise ValueError(f"Giọng đọc '{voice}' không có trong danh sách VieNeu-TTS.")
                inference_kwargs = {"text": text, "voice": selected["id"]}
            _write_diagnostic(
                trace_path, "persistent_inference_started", request_id=request_id,
                text_chars=len(text), voice_id=selected["id"],
                voice_mode="local_clone" if ref_audio_path else "preset",
                prosody_preset=command.get("prosody_preset", "expressive"),
                prosody_options=prosody_options if ref_audio_path else None,
            )
            if gpu_selected and callable(getattr(engine, "infer_stream", None)):
                # infer_stream supports the same ref_audio argument as infer.
                import numpy as np
                chunks = [
                    np.asarray(chunk, dtype=np.float32).reshape(-1)
                    for chunk in engine.infer_stream(**inference_kwargs)
                    if chunk is not None and len(chunk)
                ]
                if not chunks:
                    raise RuntimeError("VieNeu streaming không trả về dữ liệu âm thanh.")
                audio = np.concatenate(chunks)
            else:
                audio = engine.infer(**inference_kwargs)
            engine.save(audio, output_path)
            output_file = Path(output_path)
            _write_diagnostic(
                trace_path, "persistent_inference_completed", request_id=request_id,
                output_bytes=output_file.stat().st_size if output_file.exists() else 0,
            )
            response_queue.put({"type": "synth_result", "request_id": request_id, "ok": True, "voice": selected})
        except BaseException as exc:
            _write_diagnostic(
                trace_path, "persistent_inference_failed", request_id=request_id,
                exception_type=type(exc).__name__, error=str(exc),
            )
            try:
                response_queue.put({
                    "type": "synth_result", "request_id": request_id,
                    "ok": False, "error": f"{type(exc).__name__}: {exc}",
                })
            except Exception:
                pass

    synth_pool = ThreadPoolExecutor(max_workers=max_streams, thread_name_prefix="vieneu-stream")
    try:
        while True:
            try:
                command = request_queue.get()
            except (EOFError, OSError):
                break
            if not isinstance(command, dict):
                continue
            action = command.get("action")
            if action == "shutdown":
                break
            if action == "synth":
                synth_pool.submit(run_synthesis, command)
    finally:
        if synth_pool is not None:
            synth_pool.shutdown(wait=True, cancel_futures=False)
    try:
        close = getattr(engine, "close", None)
        if callable(close):
            close()
    except Exception:
        pass
    _write_diagnostic(trace_path, "persistent_worker_stopped")


class _PersistentVieNeuWorker:
    """Parent-side client for one reusable, isolated VieNeu process."""

    def __init__(self, trace_path: str | None = None) -> None:
        self.trace_path = trace_path
        context = multiprocessing.get_context("spawn")
        self.request_queue = context.Queue()
        self.response_queue = context.Queue()
        self.process = context.Process(
            target=_persistent_vieneu_worker,
            args=(self.request_queue, self.response_queue, trace_path),
            daemon=True,
            name="vieneu-persistent-isolated",
        )
        self._lock = threading.RLock()
        self._condition = threading.Condition(threading.RLock())
        self._pending_responses: dict[str, dict[str, Any]] = {}
        self._dispatcher: threading.Thread | None = None
        self._started = False

    def _wait_response(self, timeout: float, expected_request_id: str | None = None) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._started and not self.process.is_alive():
                raise RuntimeError(
                    f"Tiến trình VieNeu bị dừng/crash (exit code {self.process.exitcode}). "
                    f"Log chẩn đoán: {self.trace_path or 'không có'}"
                )
            try:
                response = self.response_queue.get(timeout=min(0.5, max(0.05, deadline - time.monotonic())))
            except Empty:
                continue
            if expected_request_id is None or response.get("request_id") == expected_request_id:
                return response
        raise RuntimeError(f"VieNeu quá thời gian xử lý. Log chẩn đoán: {self.trace_path or 'không có'}")

    def start(self, timeout: float = 900) -> dict[str, Any]:
        with self._lock:
            if not self._started:
                self.process.start()
                self._started = True
            response = self._wait_response(timeout)
            if not response.get("ok"):
                raise RuntimeError(response.get("error") or "Không khởi tạo được VieNeu worker.")
            self._dispatcher = threading.Thread(
                target=self._dispatch_responses,
                name="vieneu-response-dispatcher",
                daemon=True,
            )
            self._dispatcher.start()
            return response

    def _dispatch_responses(self) -> None:
        while self.process.is_alive():
            try:
                response = self.response_queue.get(timeout=0.5)
            except Empty:
                continue
            except (EOFError, OSError, ValueError):
                break
            request_id = response.get("request_id") if isinstance(response, dict) else None
            if request_id:
                with self._condition:
                    self._pending_responses[request_id] = response
                    self._condition.notify_all()
        with self._condition:
            self._condition.notify_all()

    def synthesize(
        self,
        output_path: str | Path,
        text: str,
        voice: str,
        timeout: float = 900,
        ref_audio_path: str | Path | None = None,
        voice_label: str | None = None,
        ref_denoise: bool = True,
        prosody_preset: str = "expressive",
    ) -> dict[str, Any]:
        request_id = secrets.token_urlsafe(10)
        with self._lock:
            if not self._started or not self.process.is_alive():
                raise RuntimeError("Tiến trình VieNeu chưa sẵn sàng; hãy nạp lại engine.")
            with self._condition:
                self._pending_responses.pop(request_id, None)
            self.request_queue.put({
                "action": "synth", "request_id": request_id,
                "output_path": str(output_path), "text": text, "voice": voice,
                "ref_audio_path": str(ref_audio_path) if ref_audio_path else None,
                "ref_denoise": bool(ref_denoise),
                "voice_label": voice_label or voice,
                "prosody_preset": str(prosody_preset or "expressive"),
            })
        deadline = time.monotonic() + timeout
        with self._condition:
            while request_id not in self._pending_responses:
                if not self.process.is_alive():
                    raise RuntimeError(
                        f"Tiến trình VieNeu bị dừng/crash (exit code {self.process.exitcode}). "
                        f"Log chẩn đoán: {self.trace_path or 'không có'}"
                    )
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RuntimeError(f"VieNeu quá thời gian xử lý. Log chẩn đoán: {self.trace_path or 'không có'}")
                self._condition.wait(timeout=min(0.5, remaining))
            response = self._pending_responses.pop(request_id)
        if not response.get("ok"):
            raise RuntimeError(response.get("error") or "VieNeu không tạo được WAV.")
        return response

    def close(self) -> None:
        with self._lock:
            if self._started and self.process.is_alive():
                try:
                    self.request_queue.put({"action": "shutdown"})
                    self.process.join(timeout=5)
                except Exception:
                    pass
            if self.process.is_alive():
                self.process.terminate()
                self.process.join(timeout=5)
            if self._dispatcher is not None and self._dispatcher.is_alive():
                self._dispatcher.join(timeout=1)
            for channel in (self.request_queue, self.response_queue):
                try:
                    channel.close()
                    channel.join_thread()
                except Exception:
                    pass


class VieNeuTTSService:
    """Lazy, crash-isolated VieNeu engine with a reusable native worker."""

    def __init__(
        self,
        output_dir: str | Path,
        engine_factory: Callable[..., Any] | None = None,
        voice_profiles_dir: str | Path | None = None,
    ) -> None:
        self.output_dir = Path(output_dir).resolve()
        self.output_dir.mkdir(parents=True, exist_ok=True)
        self.voice_profiles_dir = Path(voice_profiles_dir or (self.output_dir.parent / "voice_profiles")).resolve()
        self.voice_profiles_dir.mkdir(parents=True, exist_ok=True)
        self.voice_profiles_file = self.voice_profiles_dir / "profiles.json"
        self._profiles_lock = threading.RLock()
        self.engine_factory = engine_factory
        self._worker_process: _PersistentVieNeuWorker | None = None
        self._engine: Any | None = None
        self._voices: list[dict[str, str]] = []
        self._default_voice_id: str = DEFAULT_VOICE
        self._runtime: dict[str, str] = (
            {"backend": "onnx-cpu", "device": "cpu", "precision": "fp32"}
            if engine_factory is not None else
            {"backend": "auto-select", "device": "auto-select", "precision": "sdk-default"}
        )
        self._state = "not_started"
        self._error: str | None = None
        self._lock = threading.RLock()
        self._engine_ready_event = threading.Event()
        # Parent threads submit independent jobs to the persistent worker.
        # The child caps actual CPU work to one, but GPU mode uses VieNeu's
        # shared streaming scheduler for several concurrent requests.
        self._executor = ThreadPoolExecutor(max_workers=4, thread_name_prefix="vieneu-tts")
        self._jobs: dict[str, dict[str, Any]] = {}
        self.diagnostic_dir = self.output_dir.parent / "tts_diagnostics"
        self.diagnostic_dir.mkdir(parents=True, exist_ok=True)
        self._last_diagnostic_log: str | None = None

    def _read_voice_profiles(self) -> list[dict[str, Any]]:
        with self._profiles_lock:
            try:
                data = json.loads(self.voice_profiles_file.read_text(encoding="utf-8"))
            except FileNotFoundError:
                return []
            except (OSError, json.JSONDecodeError):
                return []
            profiles = data.get("profiles", []) if isinstance(data, dict) else []
            result: list[dict[str, Any]] = []
            for item in profiles if isinstance(profiles, list) else []:
                if not isinstance(item, dict):
                    continue
                profile_id = str(item.get("id") or "")
                name = str(item.get("name") or "").strip()
                filename = str(item.get("filename") or "")
                if not profile_id or not name or Path(filename).name != filename:
                    continue
                audio_path = (self.voice_profiles_dir / filename).resolve()
                try:
                    audio_path.relative_to(self.voice_profiles_dir)
                except ValueError:
                    continue
                if not audio_path.is_file():
                    continue
                result.append({
                    "id": profile_id,
                    "name": name,
                    "filename": filename,
                    "audio_path": str(audio_path),
                    "duration_seconds": float(item.get("duration_seconds") or 0),
                    "source_duration_seconds": float(item.get("source_duration_seconds") or item.get("duration_seconds") or 0),
                    "reference_start_seconds": float(item.get("reference_start_seconds") or 0),
                    "speech_activity": float(item.get("speech_activity") or 0),
                    # Legacy profiles created before this field keep the safe default.
                    "denoise": bool(item.get("denoise", True)),
                    "created_at": str(item.get("created_at") or ""),
                })
            return result

    def list_voice_profiles(self) -> list[dict[str, Any]]:
        """Return safe profile metadata; never expose local filesystem paths."""
        return [
            {key: profile[key] for key in ("id", "name", "duration_seconds", "source_duration_seconds", "reference_start_seconds", "speech_activity", "denoise", "created_at")}
            for profile in self._read_voice_profiles()
        ]

    def voice_profile_audio_path(self, profile_id: str) -> Path | None:
        profile = next((p for p in self._read_voice_profiles() if p["id"] == profile_id), None)
        return Path(profile["audio_path"]) if profile else None

    def add_voice_profile(
        self, name: str, audio_path: str | Path, duration_seconds: float,
        *, denoise: bool = True, source_duration_seconds: float | None = None,
        reference_start_seconds: float = 0.0, speech_activity: float = 0.0,
    ) -> dict[str, Any]:
        """Persist a locally uploaded reference clip for VieNeu zero-shot cloning."""
        clean_name = " ".join(str(name or "").split())
        if not clean_name or len(clean_name) > 60:
            raise ValueError("Tên hồ sơ giọng phải có từ 1 đến 60 ký tự.")
        if duration_seconds < 3.0:
            raise ValueError("Mẫu giọng cần dài ít nhất 3 giây; khuyến nghị 3–8 giây.")
        if duration_seconds > 8.1:
            raise ValueError("Hồ sơ tham chiếu VieNeu v3 cần tối đa 8 giây. Hãy chuẩn bị lại đoạn mẫu.")
        source = Path(audio_path).resolve()
        try:
            source.relative_to(self.voice_profiles_dir)
        except ValueError as exc:
            raise ValueError("File mẫu giọng phải nằm trong thư mục hồ sơ giọng của ứng dụng.") from exc
        if not source.is_file():
            raise ValueError("Không tìm thấy file mẫu giọng vừa tải lên.")
        with self._profiles_lock:
            profiles = self._read_voice_profiles()
            if any(p["name"].casefold() == clean_name.casefold() for p in profiles):
                raise ValueError("Tên hồ sơ giọng đã tồn tại. Hãy chọn tên khác.")
            profile_id = secrets.token_hex(8)
            record = {
                "id": profile_id,
                "name": clean_name,
                "filename": source.name,
                "duration_seconds": round(float(duration_seconds), 2),
                "source_duration_seconds": round(float(source_duration_seconds if source_duration_seconds is not None else duration_seconds), 2),
                "reference_start_seconds": round(max(0.0, float(reference_start_seconds)), 2),
                "speech_activity": round(max(0.0, min(1.0, float(speech_activity))), 3),
                "denoise": bool(denoise),
                "created_at": _utc_now(),
            }
            existing = []
            try:
                raw = json.loads(self.voice_profiles_file.read_text(encoding="utf-8"))
                existing = raw.get("profiles", []) if isinstance(raw, dict) else []
            except (OSError, json.JSONDecodeError):
                existing = []
            existing = [x for x in existing if isinstance(x, dict)]
            existing.append(record)
            temp = self.voice_profiles_file.with_suffix(".json.tmp")
            temp.write_text(json.dumps({"version": 1, "profiles": existing}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            try:
                os.chmod(temp, 0o600)
            except OSError:
                pass
            os.replace(temp, self.voice_profiles_file)
        return {key: record[key] for key in (
            "id", "name", "duration_seconds", "source_duration_seconds",
            "reference_start_seconds", "speech_activity", "denoise", "created_at",
        )}

    def remove_voice_profile(self, profile_id: str) -> bool:
        with self._profiles_lock:
            profiles = self._read_voice_profiles()
            target = next((p for p in profiles if p["id"] == profile_id), None)
            if target is None:
                return False
            raw_profiles = []
            try:
                raw = json.loads(self.voice_profiles_file.read_text(encoding="utf-8"))
                raw_profiles = raw.get("profiles", []) if isinstance(raw, dict) else []
            except (OSError, json.JSONDecodeError):
                raw_profiles = []
            kept = [x for x in raw_profiles if isinstance(x, dict) and x.get("id") != profile_id]
            temp = self.voice_profiles_file.with_suffix(".json.tmp")
            temp.write_text(json.dumps({"version": 1, "profiles": kept}, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
            try:
                os.chmod(temp, 0o600)
            except OSError:
                pass
            os.replace(temp, self.voice_profiles_file)
            try:
                Path(target["audio_path"]).unlink(missing_ok=True)
            except OSError:
                pass
            return True

    def _find_voice_profile(self, voice_id: str) -> dict[str, Any] | None:
        if not voice_id.startswith("clone:"):
            return None
        profile_id = voice_id.split(":", 1)[1]
        return next((p for p in self._read_voice_profiles() if p["id"] == profile_id), None)

    def _prune_jobs_locked(self) -> None:
        cutoff = time.time() - JOB_TTL_SECONDS
        expired = [key for key, job in self._jobs.items() if job.get("created_epoch", 0) < cutoff]
        for key in expired:
            job = self._jobs.pop(key, None)
            audio_path = job.get("audio_path") if job else None
            if audio_path:
                try:
                    Path(audio_path).unlink(missing_ok=True)
                except OSError:
                    pass
        if len(self._jobs) > 100:
            oldest = sorted(self._jobs, key=lambda key: self._jobs[key].get("created_epoch", 0))
            for key in oldest[:len(self._jobs) - 100]:
                job = self._jobs.pop(key, None)
                audio_path = job.get("audio_path") if job else None
                if audio_path:
                    try:
                        Path(audio_path).unlink(missing_ok=True)
                    except OSError:
                        pass

    def _make_engine(self):
        if self.engine_factory is not None:
            # Test-only injection point; production uses the persistent worker
            # and SDK hardware auto-selection below.
            return self.engine_factory(backend="onnx", device="cpu", precision="fp32", threads=0)
        try:
            vieneu_module = importlib.import_module("vieneu")
        except ImportError as exc:
            raise RuntimeError(
                "Môi trường hiện tại chưa có SDK VieNeu-TTS cục bộ. Ứng dụng đang ưu tiên VieNeu Cloud V4; "
                "hãy cấu hình VIENEU_API_KEY hoặc khôi phục môi trường local đã cài sẵn. Không tự cài thư viện."
            ) from exc
        factory = getattr(vieneu_module, "Vieneu", None)
        if factory is None:
            raise RuntimeError("Gói vieneu không có API Vieneu như tài liệu chính chủ.")
        # Legacy helper retained for compatibility; production initialization
        # uses _persistent_vieneu_worker and does not call this helper.
        return factory(backend="onnx", device="cpu", precision="fp32", threads=0)

    @staticmethod
    def _normalize_voices(raw_voices: Any) -> list[dict[str, str]]:
        voices: list[dict[str, str]] = []
        for item in raw_voices or []:
            if isinstance(item, (tuple, list)) and len(item) >= 2:
                label, voice_id = str(item[0]).strip(), str(item[1]).strip()
            elif isinstance(item, dict):
                label = str(item.get("label") or item.get("name") or "").strip()
                voice_id = str(item.get("id") or item.get("voice_id") or label).strip()
            else:
                label = voice_id = str(item).strip()
            if label and voice_id and all(existing["id"] != voice_id for existing in voices):
                voices.append({"label": label, "id": voice_id})
        if not voices:
            raise RuntimeError("VieNeu-TTS đã nạp nhưng không trả về danh sách giọng dựng sẵn.")
        return voices

    def _diagnostic_path(self, action: str) -> Path:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
        path = self.diagnostic_dir / f"vieneu-{action}-{stamp}.jsonl"
        self._last_diagnostic_log = str(path)
        return path

    def _load_engine(self) -> None:
        with self._lock:
            if self._state == "ready" and self._engine is not None:
                self._engine_ready_event.set()
                return
            self._state = "loading"
            self._error = None
            self._engine_ready_event.clear()
        try:
            if self.engine_factory is None:
                worker = _PersistentVieNeuWorker(trace_path=str(self._diagnostic_path("worker")))
                try:
                    probe = worker.start(timeout=900)
                except Exception:
                    worker.close()
                    raise
                engine = "persistent-isolated-worker"
                voices = self._normalize_voices(probe.get("voices"))
                runtime = probe.get("runtime") or {}
                self._worker_process = worker
            else:
                engine = self._make_engine()
                voices = self._normalize_voices(engine.list_preset_voices())
                runtime = {"backend": "onnx", "device": "cpu", "precision": "fp32"}
            default_voice = next(
                (item["id"] for item in voices
                 if item["id"].casefold() == DEFAULT_VOICE.casefold()
                 or item["label"].casefold() == DEFAULT_VOICE.casefold()),
                voices[0]["id"],
            )
            with self._lock:
                self._engine = engine
                self._voices = voices
                self._default_voice_id = default_voice
                runtime_backend = str(runtime.get("backend", "auto-select"))
                runtime_device = str(runtime.get("device", "auto-select"))
                if runtime_backend.casefold() == "onnx" and runtime_device.casefold() == "cpu":
                    runtime_backend = "onnx-cpu"
                self._runtime = {
                    "backend": runtime_backend,
                    "device": runtime_device,
                    "precision": str(runtime.get("precision", "sdk-default")),
                    "max_streams": str(runtime.get("max_streams", "1")),
                }
                self._state = "ready"
                self._error = None
                self._engine_ready_event.set()
        except Exception as exc:  # surfaced through /api/tts/status and job status
            message = str(exc).strip() or exc.__class__.__name__
            with self._lock:
                self._state = "error"
                self._error = message
                self._engine_ready_event.set()
            raise

    def _schedule_load_locked(self) -> None:
        if self._state == "not_started":
            self._state = "loading"
            self._engine_ready_event.clear()
            self._executor.submit(self._load_engine)
        elif self._state == "error":
            # Explicit retry after a failed download or transient startup problem.
            self._state = "loading"
            self._error = None
            self._engine_ready_event.clear()
            self._executor.submit(self._load_engine)

    def start_initialize(self) -> dict[str, Any]:
        with self._lock:
            self._schedule_load_locked()
            return self.status()

    def status(self) -> dict[str, Any]:
        with self._lock:
            installed = find_spec("vieneu") is not None if self.engine_factory is None else True
            return {
                "available": installed,
                "state": self._state,
                "loaded": self._state == "ready" and self._engine is not None,
                "backend": self._runtime.get("backend", "auto-select"),
                "device": self._runtime.get("device", "auto-select"),
                "precision": self._runtime.get("precision", "sdk-default"),
                "max_concurrent_requests": max(1, int(self._runtime.get("max_streams", "1") or "1")),
                "sample_rate": 48000,
                "model": "VieNeu-TTS v3 Turbo",
                "voices": (list(self._voices) + [
                    {"id": f"clone:{profile['id']}", "label": f"{profile['name']} · Giọng nhân bản", "is_clone": True}
                    for profile in self._read_voice_profiles()
                ]) if self._state == "ready" else [],
                "cloned_voices": self.list_voice_profiles(),
                "default_voice": self._default_voice_id,
                "default_voice_label": next(
                    (item["label"] for item in self._voices if item["id"] == self._default_voice_id),
                    DEFAULT_VOICE,
                ),
                "error": self._error,
                "diagnostic_log": (
                    str(Path(self._last_diagnostic_log).relative_to(self.output_dir.parent.parent))
                    if self._last_diagnostic_log and Path(self._last_diagnostic_log).is_relative_to(self.output_dir.parent.parent)
                    else self._last_diagnostic_log
                ),
            }

    def submit_synthesis(
        self, text: str, voice: str = DEFAULT_VOICE, *, prosody_preset: str = "expressive"
    ) -> str:
        prosody_preset = prosody_preset if prosody_preset in TTS_PROSODY_PRESETS else "expressive"
        job_id = secrets.token_urlsafe(14)
        clone_profile = self._find_voice_profile(voice)
        if voice.startswith("clone:") and clone_profile is None:
            raise ValueError("Không tìm thấy hồ sơ giọng nhân bản. Hãy tải lại danh sách giọng hoặc thêm lại mẫu.")
        if clone_profile:
            text = prepare_local_clone_text(text)
            if not text.strip():
                raise ValueError("Nội dung sau khi chuẩn bị cho giọng đọc đang trống.")
        with self._lock:
            self._prune_jobs_locked()
            self._schedule_load_locked()
            job = {
                "id": job_id,
                "status": "queued",
                "phase": "queued",
                "progress_percent": 0,
                "progress_indeterminate": False,
                "message": "Đã nhận yêu cầu. Đang chuẩn bị worker VieNeu dùng chung model.",
                "created_at": _utc_now(),
                "created_epoch": time.time(),
                "text_chars": len(text),
                "voice": clone_profile["name"] if clone_profile else voice,
                "voice_id": voice,
                "voice_mode": "local_clone" if clone_profile else "preset",
                "prosody_preset": prosody_preset if clone_profile else "default",
                "audio_path": None,
                "error": None,
            }
            self._jobs[job_id] = job
            self._executor.submit(self._run_synthesis, job_id, text, voice, clone_profile, prosody_preset)
        return job_id

    def _run_synthesis(
        self, job_id: str, text: str, voice: str,
        clone_profile: dict[str, Any] | None = None, prosody_preset: str = "expressive",
    ) -> None:
        self._update_job(job_id, status="running", phase="loading_engine", progress_percent=8,
                         progress_indeterminate=True,
                         message="Đang chuẩn bị worker VieNeu-TTS; lần đầu cần tải model và codec.")
        output_path: Path | None = None
        try:
            with self._lock:
                ready = self._state == "ready" and self._engine is not None
                state = self._state
                error = self._error
            if not ready:
                if state == "error":
                    raise RuntimeError(error or "Không khởi tạo được VieNeu-TTS.")
                if not self._engine_ready_event.wait(timeout=900):
                    raise RuntimeError("VieNeu-TTS vẫn chưa khởi tạo xong sau 15 phút.")
                with self._lock:
                    ready = self._state == "ready" and self._engine is not None
                    error = self._error
                if not ready:
                    raise RuntimeError(error or "Không khởi tạo được VieNeu-TTS.")
            with self._lock:
                engine = self._engine
                voices = list(self._voices)
            if engine is None:
                raise RuntimeError("VieNeu-TTS chưa sẵn sàng sau khi nạp model.")
            if clone_profile:
                selected = {"id": voice, "label": clone_profile["name"]}
            else:
                selected = next((item for item in voices if item["id"] == voice), None)
                if selected is None:
                    selected = next((item for item in voices if item["label"].casefold() == voice.casefold()), None)
                if selected is None:
                    raise ValueError(f"Giọng đọc '{voice}' không có trong danh sách VieNeu-TTS.")
            voice_id = selected["id"]
            self._update_job(job_id, voice=selected["label"], voice_id=voice_id,
                             voice_mode="local_clone" if clone_profile else "preset",
                             status="running", phase="synthesizing", progress_percent=28,
                             progress_indeterminate=True,
                             message=(f"Đang tổng hợp {len(text):,} ký tự bằng hồ sơ giọng {selected['label']} (Local Voice Cloning)."
                                      if clone_profile else
                                      f"Đang tổng hợp {len(text):,} ký tự bằng giọng {selected['label']} (VieNeu tự chọn GPU/CPU)."))
            output_path = self.output_dir / f"vieneu-{job_id}.wav"
            ref_audio_path = clone_profile["audio_path"] if clone_profile else None
            if self.engine_factory is None:
                worker = self._worker_process
                if worker is None:
                    raise RuntimeError("Tiến trình VieNeu chưa được khởi tạo.")
                isolated = worker.synthesize(
                    output_path, text, voice_id, timeout=900,
                    ref_audio_path=ref_audio_path,
                    voice_label=selected["label"],
                    ref_denoise=bool(clone_profile.get("denoise", True)) if clone_profile else True,
                    prosody_preset=prosody_preset,
                )
                selected = isolated.get("voice", selected)
            else:
                if clone_profile:
                    audio = engine.infer(
                        text=text, ref_audio=ref_audio_path,
                        denoise=bool(clone_profile.get("denoise", True)),
                        use_ref_codes=True, **_prosody_options(prosody_preset),
                    )
                else:
                    audio = engine.infer(text=text, voice=voice_id)
                engine.save(audio, str(output_path))
            self._update_job(job_id, phase="validating", progress_percent=92,
                             progress_indeterminate=True,
                             message="Đã nhận âm thanh từ VieNeu; đang kiểm tra WAV 48 kHz.")
            if not output_path.is_file() or output_path.stat().st_size < 44:
                raise RuntimeError("VieNeu-TTS không tạo được file WAV hợp lệ.")
            try:
                with wave.open(str(output_path), "rb") as wav_file:
                    sample_rate = wav_file.getframerate()
                    frame_count = wav_file.getnframes()
                    channels = wav_file.getnchannels()
            except (wave.Error, EOFError, OSError) as exc:
                raise RuntimeError("File VieNeu-TTS xuất ra không phải WAV hợp lệ.") from exc
            if sample_rate != 48_000 or frame_count <= 0 or channels <= 0:
                raise RuntimeError(
                    f"File WAV không đúng định dạng mong đợi (48 kHz, có dữ liệu). Nhận được {sample_rate} Hz."
                )
            self._update_job(job_id, status="completed", phase="done", progress_percent=100,
                             progress_indeterminate=False,
                             message="Đã tạo xong âm thanh WAV 48 kHz bằng VieNeu-TTS.",
                             audio_path=str(output_path), audio_bytes=output_path.stat().st_size,
                             sample_rate=sample_rate, duration_seconds=round(frame_count / sample_rate, 2),
                             channels=channels, completed_at=_utc_now(), error=None)
        except Exception as exc:  # noqa: BLE001 - expose actionable local error
            if output_path is not None:
                try:
                    output_path.unlink(missing_ok=True)
                except OSError:
                    pass
            message = str(exc).strip() or exc.__class__.__name__
            if self.engine_factory is None and self._worker_process is not None and not self._worker_process.process.is_alive():
                try:
                    self._worker_process.close()
                except Exception:
                    pass
                self._worker_process = None
                with self._lock:
                    self._engine = None
                    self._state = "error"
                    self._error = message
            if "huggingface" in message.lower() or "connection" in message.lower() or "timeout" in message.lower():
                message = f"Không tải được model VieNeu-TTS từ Hugging Face. Kiểm tra mạng rồi thử lại. Chi tiết: {message}"
            self._update_job(job_id, status="failed", phase="failed", progress_percent=100,
                             progress_indeterminate=False, message=message,
                             error={"code": "VIENEU_TTS_FAILED", "message": message},
                             completed_at=_utc_now())

    def _update_job(self, job_id: str, **changes: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                job.update(changes)

    def get_job(self, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            return {key: value for key, value in job.items()
                    if key not in {"created_epoch", "audio_path"}}

    def close(self) -> None:
        worker = self._worker_process
        self._worker_process = None
        if worker is not None:
            worker.close()
        executor = getattr(self, "_executor", None)
        if executor is not None:
            executor.shutdown(wait=False, cancel_futures=True)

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
