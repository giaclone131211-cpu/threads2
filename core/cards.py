"""Thẻ bài kiểu Threads: dựng HTML từ dữ liệu đã cào rồi chụp thành PNG bằng Chromium.

Nguyên tắc: chỉ hiện số liệu có thật (tim, bình luận). Khi bật chế độ mờ, HTML gửi
cho Chromium không chứa tên thật hay ảnh đại diện thật, nên PNG không thể lộ chúng.
"""
from __future__ import annotations

import base64
import html as html_lib
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal
from urllib.parse import urlparse
from urllib.request import Request, urlopen

CARD_WIDTH = 948
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_TEXT_CHARS = 1000
MAX_CARD_IMAGES = 10
MIN_BODY_SIZE = 28
IMAGE_TIMEOUT_S = 8
_BODY_TIERS = ((150, 46), (300, 40), (500, 34), (800, 30))


def _urlopen(request, timeout=IMAGE_TIMEOUT_S):
    return urlopen(request, timeout=timeout)  # noqa: S310 - chỉ http(s), đã kiểm tra ở nơi gọi


def format_count(n: int | None) -> str:
    """2100 -> '2,1K', 115 -> '115'. Số 0 (hoặc rỗng) trả chuỗi rỗng: Threads ẩn số 0."""
    if not n or n <= 0:
        return ""
    if n < 1000:
        return str(n)

    def one_decimal(value: Decimal) -> str:
        rounded = value.quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
        text = f"{rounded:f}"
        return (text[:-2] if text.endswith(".0") else text).replace(".", ",")

    thousands = (Decimal(n) / 1000).quantize(Decimal("0.1"), rounding=ROUND_HALF_UP)
    if thousands < 1000:
        return one_decimal(Decimal(n) / 1000) + "K"
    return one_decimal(Decimal(n) / 1_000_000) + "M"


def relative_time(iso: str | None, now: datetime | None = None) -> str:
    """'7 giờ', '1 ngày'... tính theo thời điểm dựng thẻ. Không đọc được thì trả rỗng."""
    if not iso:
        return ""
    try:
        moment = datetime.fromisoformat(iso)
    except (TypeError, ValueError):
        return ""
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    seconds = int(((now or datetime.now(timezone.utc)) - moment).total_seconds())
    if seconds < 60:
        return "Vừa xong"
    if seconds < 3600:
        return f"{seconds // 60} phút"
    if seconds < 86400:
        return f"{seconds // 3600} giờ"
    days = seconds // 86400
    if days < 7:
        return f"{days} ngày"
    if days < 365:
        return f"{days // 7} tuần"
    return f"{days // 365} năm"


@dataclass(frozen=True)
class CardSpec:
    username: str
    text: str
    likes: int
    replies: int
    posted_at: str | None
    avatar_url: str | None
    image_url: str | None
    is_post: bool
    image_urls: tuple[str, ...] = ()

    @classmethod
    def from_record(cls, record: dict, *, is_post: bool) -> "CardSpec":
        raw_images = record.get("image_urls") or []
        if isinstance(raw_images, str):
            raw_images = [raw_images]
        if not raw_images:
            # Tương thích các kết quả cào cũ chỉ có một trường image_url.
            single_image = record.get("image_url") or record.get("display_url") or record.get("thumbnail_src")
            raw_images = [single_image] if single_image else []
        images = tuple(dict.fromkeys(
            str(url).strip() for url in raw_images
            if isinstance(url, str) and url.strip().startswith(("https://", "http://"))
        ))[:MAX_CARD_IMAGES]
        return cls(
            username=str(record.get("username") or ""),
            text=str(record.get("text") or ""),
            likes=int(record.get("likes") or 0),
            replies=int(record.get("replies") or 0),
            posted_at=record.get("posted_at"),
            avatar_url=record.get("avatar_url"),
            image_url=images[0] if images else None,
            is_post=is_post,
            image_urls=images,
        )


def fetch_image_data_uri(url: str | None) -> str | None:
    """Tải ảnh (http/https, ảnh thật, tối đa 5 MB) và nhúng dạng data URI. Lỗi thì trả None."""
    if not url or urlparse(url).scheme not in ("http", "https"):
        return None
    try:
        with _urlopen(Request(url, headers={"User-Agent": "Mozilla/5.0"}), timeout=IMAGE_TIMEOUT_S) as resp:
            ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if not ctype.startswith("image/") or "svg" in ctype:
                return None
            body = resp.read(MAX_IMAGE_BYTES + 1)
    except Exception:  # noqa: BLE001 - ảnh chỉ là phần phụ của thẻ
        return None
    if not body or len(body) > MAX_IMAGE_BYTES:
        return None
    return f"data:{ctype};base64,{base64.b64encode(body).decode('ascii')}"


def _body_size_and_text(text: str) -> tuple[int, str]:
    text = text.strip()
    for limit, size in _BODY_TIERS:
        if len(text) <= limit:
            return size, text
    if len(text) > MAX_TEXT_CHARS:
        text = text[:MAX_TEXT_CHARS].rstrip() + "…"
    return MIN_BODY_SIZE, text


_ICONS = {
    "heart": '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 20.5s-7.5-4.6-7.5-10.2A4.3 4.3 0 0 1 12 7.7a4.3 4.3 0 0 1 7.5 2.6c0 5.6-7.5 10.2-7.5 10.2z"/></svg>',
    "comment": '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M20.5 11.8a8.3 8.3 0 0 1-12.2 7.3L3.5 20.5l1.4-4.6A8.3 8.3 0 1 1 20.5 11.8z"/></svg>',
    "repost": '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M4 11V9a3 3 0 0 1 3-3h12m0 0-3-3m3 3-3 3M20 13v2a3 3 0 0 1-3 3H5m0 0 3 3m-3-3 3-3"/></svg>',
    "share": '<svg viewBox="0 0 24 24" width="44" height="44" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M21 3 10 14M21 3l-6.5 18-4-7.5L3 9.5z"/></svg>',
}

_CSS = """
*{box-sizing:border-box}
html,body{margin:0;background:transparent}
body{font-family:"Segoe UI",Arial,"Noto Sans","DejaVu Sans","Segoe UI Emoji","Noto Color Emoji",sans-serif}
.card{width:948px;padding:40px 44px 36px;background:#141414;border:2px solid #2c2c2c;border-radius:36px;color:#f3f5f7}
.head{display:flex;align-items:center;gap:22px}
.avatar{width:92px;height:92px;border-radius:50%;object-fit:cover;flex:none;background:linear-gradient(135deg,#3a3f45,#23272b)}
.meta{display:flex;align-items:baseline;gap:16px;min-width:0}
.name{font-size:40px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.time{font-size:32px;color:#8a9097}
.blur{filter:blur(9px)}
.body{margin-top:26px;font-size:var(--body-size);line-height:1.42;white-space:pre-wrap;overflow-wrap:anywhere}
.photos{display:grid;gap:8px;margin-top:26px;overflow:hidden;border-radius:24px;max-height:900px}
.photos-1{grid-template-columns:1fr;grid-auto-rows:auto}
.photos-2{grid-template-columns:1fr 1fr;grid-auto-rows:280px}
.photos-3,.photos-4{grid-template-columns:1fr 1fr;grid-auto-rows:210px}
.photos-5,.photos-6,.photos-7,.photos-8,.photos-9,.photos-10{grid-template-columns:1fr 1fr;grid-auto-rows:160px}
.photos-5 .photo-missing,.photos-6 .photo-missing,.photos-7 .photo-missing,.photos-8 .photo-missing,.photos-9 .photo-missing,.photos-10 .photo-missing{min-height:120px}
.photo{display:block;width:100%;height:100%;min-height:120px;max-height:440px;object-fit:cover}
.photos-1 .photo{max-height:900px;min-height:190px}
.photos-3 .photo:first-child{grid-row:span 2}
.photo-missing{display:flex;align-items:center;justify-content:center;min-height:190px;padding:20px;border:2px dashed #3a3f45;border-radius:16px;color:#8a9097;font-size:24px;text-align:center}
.actions{display:flex;gap:52px;margin-top:30px;color:#9aa1a8}
.act{display:flex;align-items:center;gap:12px}
.count{font-size:34px}
"""


def _mask_own_name(text: str, username: str) -> str:
    """Escape văn bản; tên chính chủ trong nội dung bị thay bằng ô mờ giữ chỗ.

    Tên dài (từ 4 ký tự) bị che cả khi viết trơn; tên ngắn chỉ bị che khi có dấu @,
    vì che mọi chỗ khớp của "an" hay "ly" sẽ phá nát câu chữ.
    """
    if not username:
        return html_lib.escape(text)
    name = re.escape(username)
    at = "@" if len(username) < 4 else "@?"
    pattern = re.compile(rf"(?<![\w.]){at}{name}(?!\w)(?!\.\w)", re.IGNORECASE)
    mask = '<span class="blur">' + "x" * max(4, min(len(username), 20)) + "</span>"
    return mask.join(html_lib.escape(part) for part in pattern.split(text))


def build_card_html(spec: CardSpec, *, blur: bool, avatar_data_uri: str | None = None,
                    image_data_uri: str | None = None, image_data_uris: list[str | None] | None = None) -> str:
    size, text = _body_size_and_text(spec.text)
    if blur:
        name_html = '<span class="name blur">' + "x" * max(6, min(len(spec.username), 20)) + "</span>"
        avatar_html = '<div class="avatar ph blur"></div>'
        body_html = _mask_own_name(text, spec.username)
    else:
        name_html = f'<span class="name">{html_lib.escape(spec.username)}</span>'
        avatar_html = (f'<img class="avatar" src="{html_lib.escape(avatar_data_uri)}" alt="">'
                       if avatar_data_uri else '<div class="avatar ph"></div>')
        body_html = html_lib.escape(text)
    when = relative_time(spec.posted_at)
    time_html = f'<span class="time">{html_lib.escape(when)}</span>' if when else ""
    media_html = ""
    image_urls = list(spec.image_urls or (() if not spec.image_url else (spec.image_url,)))[:MAX_CARD_IMAGES]
    if image_data_uris is None:
        image_data_uris = [image_data_uri] if image_urls else []
    if image_urls:
        media_items = []
        for index, data_uri in enumerate(image_data_uris[:len(image_urls)]):
            if data_uri:
                media_items.append(f'<img class="photo" src="{html_lib.escape(data_uri)}" alt="Ảnh đính kèm {index + 1}" loading="eager">')
            else:
                media_items.append(f'<div class="photo-missing">Ảnh đính kèm {index + 1} không tải được</div>')
        while len(media_items) < len(image_urls):
            media_items.append(f'<div class="photo-missing">Ảnh đính kèm {len(media_items) + 1} không tải được</div>')
        media_html = f'<div class="photos photos-{len(image_urls)}">' + "".join(media_items) + '</div>'

    def action(icon: str, number: int = 0) -> str:
        count = format_count(number)
        count_html = f'<span class="count">{count}</span>' if count else ""
        return f'<span class="act" data-icon="{icon}">{_ICONS[icon]}{count_html}</span>'

    return (
        '<!doctype html><html lang="vi"><head><meta charset="utf-8"><style>' + _CSS + "</style></head><body>"
        f'<div class="card" style="--body-size:{size}px">'
        f'<div class="head">{avatar_html}<div class="meta">{name_html}{time_html}</div></div>'
        f'<div class="body">{body_html}</div>{media_html}'
        f'<div class="actions">{action("heart", spec.likes)}{action("comment", spec.replies)}'
        f'{action("repost")}{action("share")}</div>'
        "</div></body></html>"
    )


class PlaywrightCardRenderer:
    """Mở một Chromium cho cả lượt, chụp mỗi thẻ thành PNG nền trong suốt ở góc bo tròn."""

    def __init__(self, scale: float = 2.0):
        self.scale = scale

    def render_many(self, htmls: list[str]) -> list[bytes]:
        return self.render_many_sized([(html, self.scale) for html in htmls])

    def render_many_sized(self, jobs: list[tuple[str, float]]) -> list[bytes]:
        """Render nhiều thẻ trong cùng Chromium, cho phép ảnh carousel dùng scale nhẹ hơn."""
        from playwright.sync_api import sync_playwright

        results: list[bytes] = []
        with sync_playwright() as playwright:
            browser = playwright.chromium.launch(headless=True)
            try:
                for html, scale in jobs:
                    page = browser.new_page(viewport={"width": CARD_WIDTH + 60, "height": 900},
                                            device_scale_factor=max(0.75, min(2.0, float(scale))))
                    try:
                        page.set_content(html, wait_until="load")
                        page.evaluate("document.fonts.ready")
                        results.append(page.locator(".card").screenshot(type="png", omit_background=True))
                    finally:
                        page.close()
            finally:
                browser.close()
        return results
