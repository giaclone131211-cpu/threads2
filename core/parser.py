"""Parser thuần (không cần mạng): HTML đã render -> dữ liệu, theo selector trong selectors.json."""
import json
import re
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urljoin

from bs4 import BeautifulSoup

from .errors import ScrapeError
from .models import Comment, Post, SearchHit
from .numbers import parse_count

DEFAULT_SELECTORS = Path(__file__).with_name('selectors.json')
BASE_URL = 'https://www.threads.com'


def load_selectors(path: Path | None = None) -> dict:
    return json.loads(Path(path or DEFAULT_SELECTORS).read_text(encoding='utf-8'))


def _marker_hit(soup: BeautifulSoup, page_text: str, marker: dict) -> bool:
    if any(soup.select_one(sel) for sel in marker.get('selectors', [])):
        return True
    return any(t.casefold() in page_text for t in marker.get('texts', []))


def detect_block(html: str, selectors: dict) -> ScrapeError | None:
    """Nhận ra trang riêng tư, bị chặn, hoặc có hộp/màn chắn đăng nhập."""
    soup = BeautifulSoup(html, 'html.parser')
    text = soup.get_text(' ').casefold()
    markers = selectors.get('block_markers', {})
    messages = {
        'private': ('PRIVATE', 'Bài hoặc tài khoản ở chế độ riêng tư.'),
        'blocked': ('BLOCKED', 'Threads đang chặn hoặc giới hạn truy cập.'),
        'login_wall': ('LOGIN_WALL', 'Threads đòi đăng nhập để xem thêm.'),
    }
    for name in ('private', 'blocked', 'login_wall'):
        if _marker_hit(soup, text, markers.get(name, {})):
            return ScrapeError(*messages[name])
    return None


def _text(node, sel: str) -> str:
    el = node.select_one(sel) if sel else None
    if el is None:
        return ''
    return unicodedata.normalize('NFC', el.get_text('\n', strip=True))


def _count(node, sel: str) -> int:
    t = _text(node, sel)
    if not re.search(r'\d', t):
        return 0
    try:
        return parse_count(t)
    except ValueError:
        raise ScrapeError('PARSE_FAILED', f'Không đọc được số tim hoặc số comment: {t!r}') from None


def _attr(node, sel: str, attr: str) -> str | None:
    el = node.select_one(sel) if sel else None
    return el.get(attr) if el is not None and el.get(attr) else None


def _images(node, sel: str) -> list[str]:
    return [img['src'] for img in node.select(sel) if img.get('src')] if sel else []


def _walk(o):
    if isinstance(o, dict):
        yield o
        for v in o.values():
            yield from _walk(v)
    elif isinstance(o, list):
        for v in o:
            yield from _walk(v)


def _json_blocks(soup: BeautifulSoup):
    """Các khối JSON nhúng của Threads (script type=application/json) có chứa bài hoặc trả lời."""
    for sc in soup.find_all('script', type='application/json'):
        raw = sc.string or sc.get_text()
        if '"like_count"' not in raw and '"direct_replies"' not in raw:
            continue
        try:
            yield json.loads(raw)
        except ValueError:
            continue


def _is_post(o: dict) -> bool:
    return isinstance(o.get('user'), dict) and 'like_count' in o and 'text_post_app_info' in o and 'code' in o


def _page_code(soup: BeautifulSoup, selectors: dict) -> str | None:
    href = _attr(soup, selectors.get('post_page', {}).get('canonical', ''), 'href') or ''
    m = re.search(r'/post/([^/?#]+)', href)
    return m.group(1) if m else None


def _iso(ts) -> str | None:
    return datetime.fromtimestamp(ts, timezone.utc).isoformat(timespec='seconds') if isinstance(ts, (int, float)) else None


def _post_images(node: dict) -> list[str]:
    """Lấy ảnh đính kèm đúng thứ tự, không cộng ảnh cover với carousel.

    Threads có payload trong đó node cấp bình luận chứa image_versions2 như một
    thumbnail/cover của album, đồng thời carousel_media đã chứa *toàn bộ* ảnh
    đính kèm. Cộng node + carousel_media sẽ làm ảnh đầu tiên xuất hiện hai lần.
    Khi carousel_media có phần tử, coi đây là nguồn chuẩn; chỉ fallback về node
    cho bài/ bình luận có một ảnh đơn.
    """
    urls: list[str] = []
    carousel = [m for m in (node.get('carousel_media') or []) if isinstance(m, dict)]
    media = carousel if carousel else [node]

    def _identity(url: str) -> tuple[str, str]:
        # CDN thường thay query token/size nhưng vẫn trỏ cùng một file ảnh.
        from urllib.parse import urlsplit
        parts = urlsplit(url)
        return (parts.netloc.lower(), parts.path)

    seen: set[tuple[str, str]] = set()
    for item in media:
        versions = item.get('image_versions2') or item.get('image_versions') or {}
        candidates = versions.get('candidates') or []
        # Threads thường xếp ảnh lớn trước; giữ thứ tự nguồn để không đảo carousel.
        ordered = [candidate.get('url') for candidate in candidates if isinstance(candidate, dict)]
        ordered.extend([
            item.get('display_url'), item.get('thumbnail_src'),
            item.get('thumbnail_url'), item.get('image_url'),
        ])
        for url in ordered:
            if not isinstance(url, str) or not url.startswith(('https://', 'http://')):
                continue
            identity = _identity(url)
            if identity in seen:
                continue
            seen.add(identity)
            urls.append(url)
            break
        if len(urls) >= 10:
            break
    return urls


def _numeric_count(value) -> int:
    try:
        return max(0, int(float(value or 0)))
    except (TypeError, ValueError, OverflowError):
        return 0


def _comment_fields(node: dict) -> dict:
    user = node.get('user') or {}
    return dict(
        username=user.get('username') or '',
        text=unicodedata.normalize('NFC', (node.get('caption') or {}).get('text') or ''),
        likes=_numeric_count(node.get('like_count')),
        replies=_numeric_count((node.get('text_post_app_info') or {}).get('direct_reply_count')),
        posted_at=_iso(node.get('taken_at')),
        avatar_url=user.get('profile_pic_url') or None,
        image_urls=_post_images(node),
    )


def parse_post_page(html: str, selectors: dict, *, require_comments: bool = True) -> tuple[Post, list[Comment]]:
    """Đọc bài gốc và các trả lời trực tiếp từ JSON nhúng của trang bài Threads."""
    soup = BeautifulSoup(html, 'html.parser')
    block = detect_block(html, selectors)
    if block and block.code in ('PRIVATE', 'BLOCKED'):
        raise block
    blocks = list(_json_blocks(soup))
    code = _page_code(soup, selectors)
    posts = [o for b in blocks for o in _walk(b) if _is_post(o)]
    main = next((o for o in posts if code is None or o.get('code') == code), None)
    if main is None:
        raise block or ScrapeError('PARSE_FAILED', 'Không tìm thấy bài gốc trong trang.')
    # The web payload usually stores the root connection beside/around the
    # root post, rather than inside text_post_app_info. Choose the connection
    # containing the greatest number of replies whose reply_to_post_id is the
    # root id; never borrow pagination state from a nested reply's own thread.
    main_id = str(main.get('pk'))
    root_connection_candidates = []
    for block_index, block_json in enumerate(blocks):
        for item in _walk(block_json):
            direct = item.get('direct_replies') if isinstance(item, dict) else None
            if not isinstance(direct, dict):
                continue
            root_matches = 0
            for edge in direct.get('edges') or []:
                node = (edge.get('node') or {}) if isinstance(edge, dict) else {}
                for post_edge in ((node.get('posts') or {}).get('edges') or []):
                    reply = (post_edge.get('node') or {}) if isinstance(post_edge, dict) else {}
                    reply_info = reply.get('text_post_app_info') or {}
                    if str(reply_info.get('reply_to_post_id')) == main_id:
                        root_matches += 1
            info = direct.get('page_info')
            if isinstance(info, dict):
                root_connection_candidates.append((root_matches, block_index, info))
    page_info = max(root_connection_candidates, key=lambda value: (value[0], value[1]))[2] if root_connection_candidates else {}
    has_next_page = page_info.get('has_next_page') if isinstance(page_info.get('has_next_page'), bool) else None
    cursor_available = bool(page_info.get('end_cursor')) if page_info else None
    visible_text = soup.get_text(' ', strip=True).casefold()
    access_limited = any(phrase in visible_text for phrase in (
        'log in to see more replies', 'log in to view more replies',
        'đăng nhập để xem thêm câu trả lời', 'đăng nhập để xem thêm bình luận',
    ))
    post = Post(
        **_comment_fields(main),
        url=_attr(soup, selectors.get('post_page', {}).get('canonical', ''), 'href') or '',
        comments_has_next_page=has_next_page,
        comments_cursor_available=cursor_available,
        comments_access_limited=access_limited,
    )
    main_id = str(main.get('pk'))
    comments, seen = [], set()
    for b in blocks:
        for o in _walk(b):
            replies = o.get('direct_replies')
            if not isinstance(replies, dict):
                continue
            for edge in replies.get('edges') or []:
                for pe in (edge.get('node') or {}).get('posts', {}).get('edges') or []:
                    node = pe.get('node') or {}
                    tpai = node.get('text_post_app_info') or {}
                    key = node.get('code') or node.get('pk')
                    # chỉ lấy trả lời trực tiếp bài gốc, bỏ trả lời lồng
                    if str(tpai.get('reply_to_post_id')) == main_id and key not in seen:
                        seen.add(key)
                        comments.append(Comment(**_comment_fields(node)))
    if require_comments and not comments:
        raise ScrapeError('NO_COMMENTS', 'Bài này không có trả lời trực tiếp nào lấy được.')
    return post, comments


def parse_search_page(html: str, selectors: dict) -> list[SearchHit]:
    soup = BeautifulSoup(html, 'html.parser')
    block = detect_block(html, selectors)
    if block and block.code in ('PRIVATE', 'BLOCKED'):
        raise block
    cfg = selectors['search_hit']
    hits = []
    for node in soup.select(cfg['container']):
        href = _attr(node, cfg['link'], 'href')
        if not href:
            continue
        images = _images(node, cfg.get('images', ''))
        hits.append(SearchHit(
            url=urljoin(BASE_URL, href),
            username=_text(node, cfg['username']),
            excerpt=_text(node, cfg['text']),
            likes=_count(node, cfg['likes']),
            replies=_count(node, cfg['replies']),
            has_image=bool(images),
            posted_at=_attr(node, cfg['posted_at'], 'datetime'),
        ))
    if not hits:
        raise block or ScrapeError('NO_RESULTS', 'Không tìm thấy bài nào cho chủ đề này.')
    return hits
