"""Tác vụ nền dựng thẻ bài PNG. Dùng chung worker đơn với việc cào để không mở nhiều Chromium."""
from __future__ import annotations

import secrets
import shutil
import threading
import time
from dataclasses import replace
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from core.cards import MAX_CARD_IMAGES, CardSpec, PlaywrightCardRenderer, build_card_html, fetch_image_data_uri
from core.image_ocr import read_image_text_from_data_uri

CARD_TTL_SECONDS = 6 * 60 * 60
MAX_CARD_JOBS = 20


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def friendly_render_error(exc: Exception) -> str:
    message = str(exc)
    if "Executable doesn't exist" in message or "playwright install" in message.lower():
        return "Môi trường hiện tại chưa có Chromium của Playwright. Hãy khôi phục Chromium đã có trong môi trường Windows hiện tại; ứng dụng không tự tải/cài lại."
    if "No module named 'playwright'" in message:
        return "Môi trường hiện tại thiếu Playwright. Hãy chạy ứng dụng bằng .venv sẵn có; launcher không cài thêm dependencies."
    return f"Không dựng được thẻ bài: {message}"


class CardService:
    def __init__(self, output_dir: Path | str, *, executor, renderer=None,
                 fetch_image: Callable[[str | None], str | None] = fetch_image_data_uri,
                 ocr_reader: Callable[..., dict[str, Any]] = read_image_text_from_data_uri):
        self.output_dir = Path(output_dir)
        self.executor = executor
        self.renderer = renderer or PlaywrightCardRenderer()
        self.fetch_image = fetch_image
        self.ocr_reader = ocr_reader
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}

    # ---- công khai -------------------------------------------------------
    def submit(self, specs: list[CardSpec], blur: bool = True, read_image_text: bool = True) -> str:
        job_id = secrets.token_urlsafe(12)
        with self._lock:
            self._prune_locked()
            self._jobs[job_id] = {
                "id": job_id, "created_at": _now(), "created_epoch": time.time(), "error": None,
                "specs": list(specs), "read_image_text": bool(read_image_text),
                "cards": [
                    {"index": i, "kind": "post" if s.is_post else "comment", "blur": bool(blur),
                     "status": "queued", "version": 0, "error": None, "rendered_version": None,
                     "ocr_text": "", "ocr_status": "pending" if read_image_text and (s.image_urls or s.image_url) else "disabled",
                     "ocr_error": None}
                    for i, s in enumerate(specs)
                ],
                "progress": {"phase": "queued", "percent": 0, "completed": 0, "total": len(specs),
                             "indeterminate": False, "message": "Đang chờ dựng thẻ."},
            }
        self.executor.submit(self._run, job_id, list(range(len(specs))))
        return job_id

    def set_blur(self, job_id: str, index: int, blur: bool) -> dict:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                raise KeyError(job_id)
            if not 0 <= index < len(job["cards"]):
                raise IndexError(index)
            card = job["cards"][index]
            card.update(blur=bool(blur), status="queued", error=None, version=card["version"] + 1)
            job["error"] = None
            job["progress"] = {"phase": "queued", "percent": 0, "completed": 0, "total": 1,
                               "indeterminate": False, "message": f"Đang xếp hàng dựng lại thẻ {index + 1}."}
            # Ảnh cũ không còn đúng chế độ mờ: không được phục vụ nữa.
            folder = self.output_dir / job_id
            (folder / f"{index}.png").unlink(missing_ok=True)
            for stale_media in folder.glob(f"{index}-media-*.png"):
                stale_media.unlink(missing_ok=True)
        self.executor.submit(self._run, job_id, [index])
        return self._public_card(job_id, card)

    def get_job(self, job_id: str) -> dict | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None
            cards = [self._public_card(job_id, c) for c in job["cards"]]
            states = {c["status"] for c in job["cards"]}
            if states & {"queued", "rendering"}:
                status = "queued" if states == {"queued"} else "running"
            elif "failed" in states:
                status = "failed"
            else:
                status = "completed"
            return {"id": job_id, "status": status, "created_at": job["created_at"],
                    "completed": sum(1 for c in job["cards"] if c["status"] == "ready"),
                    "total": len(job["cards"]), "cards": cards, "error": job["error"],
                    "progress": dict(job.get("progress") or {})}

    def media_png_path(self, job_id: str, index: int, media_index: int) -> tuple[Path | None, str]:
        """Đường dẫn ảnh riêng trong cụm bài viết/bình luận."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None, "job"
            if not 0 <= index < len(job["cards"]):
                return None, "index"
            spec = job["specs"][index]
            media_count = len(spec.image_urls or (() if not spec.image_url else (spec.image_url,)))
            if not 0 <= media_index < media_count:
                return None, "media_index"
            if job["cards"][index]["status"] != "ready":
                return None, "not_ready"
            path = self.output_dir / job_id / f"{index}-media-{media_index}.png"
            return (path, "ok") if path.exists() else (None, "not_ready")

    def png_path(self, job_id: str, index: int) -> tuple[Path | None, str]:
        """Trả (đường dẫn, trạng thái): 'ok', 'job', 'index' hoặc 'not_ready'."""
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return None, "job"
            if not 0 <= index < len(job["cards"]):
                return None, "index"
            if job["cards"][index]["status"] != "ready":
                return None, "not_ready"
            path = self.output_dir / job_id / f"{index}.png"
            return (path, "ok") if path.exists() else (None, "not_ready")

    # ---- nội bộ ----------------------------------------------------------
    def _public_card(self, job_id: str, card: dict) -> dict:
        url = None
        media_urls = []
        spec = self._jobs[job_id]["specs"][card["index"]]
        image_urls = list(spec.image_urls or (() if not spec.image_url else (spec.image_url,)))[:MAX_CARD_IMAGES]
        if card["status"] == "ready":
            url = f"/api/cards/{job_id}/{card['index']}.png?v={card['version']}"
            media_urls = [
                f"/api/cards/{job_id}/{card['index']}/media/{media_index}.png?v={card['version']}"
                for media_index in range(len(image_urls))
            ]
        return {"index": card["index"], "kind": card["kind"], "blur": card["blur"],
                "status": card["status"], "url": url, "media_urls": media_urls,
                "media_count": len(image_urls), "error": card["error"],
                "ocr_text": str(card.get("ocr_text") or ""),
                "ocr_status": str(card.get("ocr_status") or "disabled"),
                "ocr_error": card.get("ocr_error")}

    def _run(self, job_id: str, indexes: list[int]) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            batch = []
            for i in indexes:
                card = job["cards"][i]
                card["status"] = "rendering"
                batch.append((i, card["version"], card["blur"], job["specs"][i]))
            prepare_total = sum(
                1 + (0 if blur else 1) + len(list(spec.image_urls or (() if not spec.image_url else (spec.image_url,)))[:MAX_CARD_IMAGES])
                for _i, _version, blur, spec in batch
            )
            job["progress"] = {"phase": "fetching_images", "percent": 3, "completed": 0,
                               "total": max(1, prepare_total), "indeterminate": True,
                               "message": "Đang tải ảnh đại diện và ảnh đính kèm cho từng thẻ."}
        try:
            base_htmls: list[str] = []
            media_htmls: list[str] = []
            media_jobs: list[tuple[int, int, int]] = []
            prepare_done = 0
            for i, version, blur, spec in batch:
                avatar = None
                if not blur:
                    avatar = self.fetch_image(spec.avatar_url)
                    prepare_done += 1
                    self._set_progress(job_id, phase="fetching_images", percent=min(58, 3 + int(prepare_done / max(1, prepare_total) * 55)),
                                        completed=prepare_done, total=max(1, prepare_total), indeterminate=True,
                                        message=f"Đang tải ảnh nguồn ({prepare_done}/{prepare_total}).")
                image_urls = list(spec.image_urls or (() if not spec.image_url else (spec.image_url,)))[:MAX_CARD_IMAGES]
                images = []
                ocr_chunks: list[str] = []
                ocr_errors: list[str] = []
                ocr_unavailable = False
                ocr_failed = False
                read_text = bool(self._jobs.get(job_id, {}).get("read_image_text", True))
                for image_index, image_url in enumerate(image_urls, 1):
                    image_data = self.fetch_image(image_url)
                    images.append(image_data)
                    if read_text and not image_data:
                        ocr_failed = True
                        ocr_errors.append(f"Ảnh {image_index} không tải được nên không thể đọc chữ.")
                    if read_text and image_data:
                        self._set_progress(
                            job_id, phase="reading_image_text", percent=min(60, 45 + int(image_index / max(1, len(image_urls)) * 15)),
                            completed=image_index, total=max(1, len(image_urls)), indeterminate=True,
                            message=(f"Đang đọc chữ trong ảnh {image_index}/{len(image_urls)} của thẻ {i + 1}. "
                                     "Lần đầu có thể cần tải model OCR."),
                        )
                        try:
                            ocr_result = self.ocr_reader(image_data, source_text=spec.text)
                            if isinstance(ocr_result, dict):
                                extracted = str(ocr_result.get("text") or "").strip()
                                if extracted:
                                    ocr_chunks.append(extracted)
                                if ocr_result.get("error"):
                                    ocr_errors.append(str(ocr_result["error"]))
                                result_status = str(ocr_result.get("status") or "")
                                if result_status == "unavailable":
                                    ocr_unavailable = True
                                    ocr_errors.append(str(ocr_result.get("error") or "OCR chưa sẵn sàng."))
                                elif result_status in {"failed", "invalid_image"}:
                                    ocr_failed = True
                                    if ocr_result.get("error"):
                                        ocr_errors.append(str(ocr_result["error"]))
                            elif isinstance(ocr_result, str) and ocr_result.strip():
                                ocr_chunks.append(ocr_result.strip())
                        except Exception as exc:  # OCR is optional; card rendering must continue.
                            ocr_failed = True
                            ocr_errors.append(str(exc))
                    prepare_done += 1
                    self._set_progress(job_id, phase="fetching_images", percent=min(58, 3 + int(prepare_done / max(1, prepare_total) * 55)),
                                        completed=prepare_done, total=max(1, prepare_total), indeterminate=True,
                                        message=f"Đã tải ảnh {image_index}/{len(image_urls)} của thẻ {i + 1} ({prepare_done}/{prepare_total}).")
                # OCR text from the same downloaded image bytes is cached on this card;
                # a failed OCR must never hide or prevent the original image/card.
                # Keep the text from each attached image in carousel order.
                # Repeated wording in two different screenshots may be two real
                # messages, so deduplication is deliberately limited to boxes
                # within one image by the OCR cleaner.
                ocr_text = "\n\n".join(chunk.strip() for chunk in ocr_chunks if chunk.strip())
                if len(ocr_text) > 1800:
                    ocr_text = ocr_text[:1800].rsplit("\n", 1)[0].rstrip()
                with self._lock:
                    active_job = self._jobs.get(job_id)
                    if active_job and i < len(active_job["cards"]):
                        active_card = active_job["cards"][i]
                        active_card["ocr_text"] = ocr_text
                        active_card["ocr_status"] = (
                            "disabled" if not read_text else
                            "done" if ocr_text else
                            "unavailable" if ocr_unavailable else
                            "failed" if ocr_failed else
                            "empty"
                        )
                        active_card["ocr_error"] = "; ".join(dict.fromkeys(ocr_errors))[:500] or None
                prepare_done += 1
                base_htmls.append(build_card_html(spec, blur=blur, avatar_data_uri=avatar, image_data_uris=images))
                self._set_progress(job_id, phase="preparing_cards", percent=min(62, 3 + int(prepare_done / max(1, prepare_total) * 59)),
                                   completed=prepare_done, total=max(1, prepare_total), indeterminate=False,
                                   message=f"Đã chuẩn bị nội dung thẻ {i + 1}/{len(batch)}.")
                # Dựng thêm từng ảnh riêng nhưng giữ nguyên tiêu đề, tác giả và nội dung bài.
                # Chúng thuộc cùng một phân cảnh; frontend chỉ đổi ảnh, không tạo WAV/job mới.
                for media_index, url in enumerate(image_urls):
                    media_spec = replace(spec, image_url=url, image_urls=(url,))
                    media_image = images[media_index] if media_index < len(images) else None
                    media_htmls.append(build_card_html(
                        media_spec, blur=blur, avatar_data_uri=avatar, image_data_uris=[media_image],
                    ))
                    media_jobs.append((i, version, media_index))
            self._set_progress(job_id, phase="rendering", percent=65, completed=0,
                               total=len(base_htmls) + len(media_htmls), indeterminate=True,
                               message=f"Đã chuẩn bị {len(base_htmls)} thẻ và {len(media_htmls)} ảnh riêng; Chromium đang kết xuất PNG.")
            if hasattr(self.renderer, "render_many_sized"):
                base_scale = float(getattr(self.renderer, "scale", 2.0))
                render_jobs = [(html, base_scale) for html in base_htmls]
                # Ảnh theo carousel hiển thị trong khung 1080p; scale 1x giảm bộ nhớ giải mã.
                render_jobs.extend((html, 1.0) for html in media_htmls)
                pngs = self.renderer.render_many_sized(render_jobs)
            else:
                # Renderer giả trong test/tuỳ biến vẫn dùng được hợp đồng render_many cũ.
                pngs = self.renderer.render_many(base_htmls + media_htmls)
        except Exception as exc:  # noqa: BLE001 - báo lý do cho người dùng, không im lặng
            message = friendly_render_error(exc)
            with self._lock:
                job = self._jobs.get(job_id)
                if job is not None:
                    for i, version, _blur, _spec in batch:
                        card = job["cards"][i]
                        if card["version"] == version:
                            card.update(status="failed", error=message)
                    job["error"] = {"code": "CARD_RENDER_FAILED", "message": message}
                    job["progress"] = {"phase": "failed", "percent": 100, "completed": 0,
                                       "total": max(1, len(batch)), "indeterminate": False,
                                       "message": message}
            return
        with self._lock:
            job = self._jobs.get(job_id)
            if job is None:
                return
            job["progress"] = {"phase": "saving", "percent": 94, "completed": 0,
                               "total": len(batch), "indeterminate": True,
                               "message": "Đang lưu PNG và kiểm tra đủ các ảnh trong thẻ."}
            folder = self.output_dir / job_id
            folder.mkdir(parents=True, exist_ok=True)
            base_count = len(base_htmls)
            for (i, version, _blur, _spec), png in zip(batch, pngs[:base_count]):
                card = job["cards"][i]
                if card["version"] != version:
                    continue  # người dùng đã đổi chế độ mờ trong lúc dựng: ảnh này đã cũ
                tmp = folder / f"{i}.png.tmp"
                tmp.write_bytes(png)
                tmp.replace(folder / f"{i}.png")
            for (i, version, media_index), png in zip(media_jobs, pngs[base_count:]):
                card = job["cards"][i]
                if card["version"] != version:
                    continue
                tmp = folder / f"{i}-media-{media_index}.png.tmp"
                tmp.write_bytes(png)
                tmp.replace(folder / f"{i}-media-{media_index}.png")
            for i, version, _blur, _spec in batch:
                card = job["cards"][i]
                if card["version"] == version:
                    card.update(status="ready", error=None)
            ready = sum(1 for _i, version, _blur, _spec in batch
                        if job["cards"][_i]["version"] == version and job["cards"][_i]["status"] == "ready")
            job["progress"] = {"phase": "done", "percent": 100, "completed": ready,
                               "total": len(batch), "indeterminate": False,
                               "message": f"Đã dựng xong {ready}/{len(batch)} thẻ và lưu đủ ảnh PNG."}

    def _set_progress(self, job_id: str, **progress: Any) -> None:
        with self._lock:
            job = self._jobs.get(job_id)
            if job is not None:
                job["progress"] = dict(progress)

    def _prune_locked(self) -> None:
        cutoff = time.time() - CARD_TTL_SECONDS
        expired = [k for k, j in self._jobs.items() if j["created_epoch"] < cutoff]
        if len(self._jobs) - len(expired) > MAX_CARD_JOBS:
            alive = sorted((k for k in self._jobs if k not in expired), key=lambda k: self._jobs[k]["created_epoch"])
            expired += alive[:len(alive) - MAX_CARD_JOBS]
        for key in expired:
            self._jobs.pop(key, None)
            shutil.rmtree(self.output_dir / key, ignore_errors=True)
