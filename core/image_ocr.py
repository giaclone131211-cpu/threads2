"""Local OCR for attached images (Vietnamese-first, no image upload to cloud).

The RapidOCR engine and its ONNX models are loaded lazily so ordinary app startup
and card rendering remain usable when the optional OCR dependency is unavailable.
"""
from __future__ import annotations

import base64
import re
import threading
import unicodedata
from io import BytesIO
from typing import Any

MIN_CONFIDENCE = 0.38
MAX_IMAGE_SIDE = 2200
MAX_TEXT_CHARS = 1800

_engine: Any | None = None
_engine_error: str | None = None
_engine_lock = threading.Lock()
_infer_lock = threading.Lock()


def _load_engine():
    global _engine, _engine_error
    if _engine is not None:
        return _engine
    if _engine_error:
        raise RuntimeError(_engine_error)
    with _engine_lock:
        if _engine is not None:
            return _engine
        if _engine_error:
            raise RuntimeError(_engine_error)
        try:
            from rapidocr import RapidOCR

            # PP-OCRv6 uses a multilingual model route ("multi"); Vietnamese
            # is one of the languages supported by this recognizer.
            _engine = RapidOCR(params={
                "Det.engine_type": "onnxruntime",
                "Det.lang_type": "multi",
                "Det.ocr_version": "PP-OCRv6",
                "Det.model_type": "small",
                "Rec.engine_type": "onnxruntime",
                "Rec.lang_type": "multi",
                "Rec.ocr_version": "PP-OCRv6",
                "Rec.model_type": "small",
            })
            return _engine
        except Exception as exc:  # optional dependency/model initialization
            _engine_error = (
                "Chưa sẵn sàng OCR tiếng Việt. Hãy kiểm tra gói rapidocr/onnxruntime. "
                f"Lần nhận diện đầu có thể khởi tạo model lâu hơn ({exc})."
            )
            raise RuntimeError(_engine_error) from exc


def _normal_line(value: Any) -> str:
    text = unicodedata.normalize("NFC", str(value or ""))
    text = re.sub(r"\s+", " ", text).strip(" \t\r\n•·|_-–—")
    return text


def _is_ui_metadata(line: str) -> bool:
    value = line.strip()
    folded = value.casefold()
    if not value:
        return True
    # Timestamps, relative timestamps, reaction counts and pure numeric badges.
    if re.fullmatch(r"\d{1,2}:\d{2}(?::\d{2})?", value):
        return True
    if re.fullmatch(r"\d+(?:[.,]\d+)?\s*(?:giây|phút|giờ|ngày|tuần|tháng|năm)", folded):
        return True
    # Small standalone numbers are usually reaction badges; preserve longer
    # numbers (years, amounts, codes) because they may be meaningful content.
    if re.fullmatch(r"\d{1,3}(?:[.,]\d+)?\s*(?:[KkMm%])?", value):
        return True
    if re.fullmatch(r"@?[\w.\-]{3,}", value, flags=re.UNICODE) and ("@" in value or re.search(r"\d", value)):
        return True
    if re.fullmatch(r"[\w.\-]{3,}\s+\d{1,2}\s*(?:giờ|ngày|phút|tuần)", folded, flags=re.UNICODE):
        return True
    if folded in {
        "thích", "trả lời", "bình luận", "chia sẻ", "repost", "xem thêm",
        "xem bản dịch", "dịch", "đã xem", "vừa xong", "theo dõi",
    }:
        return True
    # Lines with no letters are usually emojis, dividers or UI chrome.
    if not re.search(r"[A-Za-zÀ-ỹĐđ]", value):
        return True
    return False


def clean_ocr_lines(lines: list[tuple[float, float, str, float]], *, source_text: str = "") -> str:
    """Sort OCR boxes in reading order, filter UI chrome and remove duplicates."""
    source_norm = unicodedata.normalize("NFC", source_text or "").casefold()
    ordered = sorted(lines, key=lambda item: (round(item[0] / 12), item[1]))
    result: list[str] = []
    # Duplicate detector boxes for one physical line are close together.
    # Identical text at a different vertical position can be a real repeated
    # chat bubble and must be narrated again.
    seen: dict[str, list[tuple[float, float]]] = {}
    for y, x, raw, score in ordered:
        line = _normal_line(raw)
        if float(score or 0) < MIN_CONFIDENCE or _is_ui_metadata(line):
            continue
        key = re.sub(r"[^\w]+", "", line.casefold(), flags=re.UNICODE)
        if len(key) < 2:
            continue
        previous_positions = seen.get(key, [])
        if any(abs(y - prev_y) <= 18 and abs(x - prev_x) <= 40 for prev_y, prev_x in previous_positions):
            continue
        # Don't append OCR text already present in the post/comment caption.
        line_folded = line.casefold()
        if source_norm and (line_folded in source_norm or (len(source_norm) >= 24 and source_norm in line_folded)):
            continue
        # Suppress only a genuinely shorter OCR fragment inside an earlier
        # complete line; identical text at another position remains meaningful.
        if any(
            len(key) < len(existing_key) and key in existing_key
            for existing_key in (re.sub(r"[^\w]+", "", existing.casefold(), flags=re.UNICODE) for existing in result)
        ):
            continue
        seen.setdefault(key, []).append((y, x))
        result.append(line)
    text = "\n".join(result).strip()
    if len(text) > MAX_TEXT_CHARS:
        text = text[:MAX_TEXT_CHARS].rsplit("\n", 1)[0].rstrip()
    return text


def read_image_text_from_data_uri(data_uri: str | None, *, source_text: str = "") -> dict[str, Any]:
    """Recognize Vietnamese text from a previously downloaded image data URI."""
    if not data_uri or "," not in data_uri or not data_uri.startswith("data:image/"):
        return {"status": "no_image", "text": "", "line_count": 0}
    try:
        raw = base64.b64decode(data_uri.split(",", 1)[1], validate=True)
        if not raw or len(raw) > 8 * 1024 * 1024:
            return {"status": "invalid_image", "text": "", "line_count": 0}
        from PIL import Image, ImageOps
        import numpy as np
        import cv2

        with Image.open(BytesIO(raw)) as opened:
            image = ImageOps.exif_transpose(opened).convert("RGB")
            image.thumbnail((MAX_IMAGE_SIDE, MAX_IMAGE_SIDE))
            rgb = np.asarray(image)
        bgr = cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)
        engine = _load_engine()
        with _infer_lock:
            output = engine(bgr, use_det=True, use_cls=False, use_rec=True)
        if output is None:
            return {"status": "empty", "text": "", "line_count": 0}
        raw_boxes = getattr(output, "boxes", None)
        raw_texts = getattr(output, "txts", None)
        raw_scores = getattr(output, "scores", None)
        boxes = list(raw_boxes) if raw_boxes is not None else []
        texts = list(raw_texts) if raw_texts is not None else []
        scores = list(raw_scores) if raw_scores is not None else []
        rows: list[tuple[float, float, str, float]] = []
        for index, text in enumerate(texts):
            if not str(text or "").strip():
                continue
            try:
                box = boxes[index]
                xs = [float(point[0]) for point in box]
                ys = [float(point[1]) for point in box]
                score = float(scores[index]) if index < len(scores) else 0.0
                rows.append((sum(ys) / len(ys), min(xs), str(text), score))
            except Exception:
                continue
        spoken = clean_ocr_lines(rows, source_text=source_text)
        return {"status": "done" if spoken else "empty", "text": spoken,
                "line_count": len(spoken.splitlines()) if spoken else 0}
    except RuntimeError as exc:
        return {"status": "unavailable", "text": "", "line_count": 0, "error": str(exc)}
    except Exception as exc:  # OCR must never prevent normal card creation
        return {"status": "failed", "text": "", "line_count": 0,
                "error": f"Không nhận diện được chữ trong ảnh này: {exc}"}


def reset_ocr_engine_for_tests() -> None:
    global _engine, _engine_error
    with _engine_lock:
        _engine = None
        _engine_error = None
