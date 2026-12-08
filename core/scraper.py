"""Lớp trình duyệt (Playwright) và điều phối cào. fetch được truyền vào để test không cần mạng."""
import dataclasses
import time
from urllib.parse import quote

from .errors import ScrapeError
from .models import Comment, Post, SearchHit
from .parser import load_selectors, parse_post_page, parse_search_page
from dataclasses import dataclass

from .ranking import REPLY_WEIGHT, filter_and_rank
from .urlcheck import validate_threads_url

MAX_SEARCH_RESULTS = 20
MAX_LINKS = 20
USER_AGENT = ('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
              '(KHTML, like Gecko) Chrome/124.0 Safari/537.36')


class RenderedBrowserSession:
    """Reuse one Chromium process for a batch while isolating each page context."""

    def __init__(self, *, headless: bool = True):
        self.headless = headless
        self._playwright = None
        self._browser = None

    def __enter__(self):
        from playwright.sync_api import sync_playwright
        self._playwright = sync_playwright().start()
        try:
            self._browser = self._playwright.chromium.launch(headless=self.headless)
        except Exception:
            self._playwright.stop()
            self._playwright = None
            raise
        return self

    def fetch(self, url: str, *, scrolls: int = 8, delay_s: float = 1.5,
              timeout_s: float = 30.0, headless: bool | None = None,
              target_comments: int = 50, progress_callback=None) -> str:
        if self._browser is None:
            raise ScrapeError('PARSE_FAILED', 'Phiên Chromium chưa được khởi tạo.')
        from playwright.sync_api import TimeoutError as PlaywrightTimeout
        context = self._browser.new_context(
            user_agent=USER_AGENT, locale='en-US',
            viewport={'width': 1280, 'height': 900},
        )
        try:
            page = context.new_page()
            page.set_default_timeout(timeout_s * 1000)
            page.goto(url, wait_until='domcontentloaded')
            try:
                page.wait_for_load_state('networkidle', timeout=min(timeout_s, 10) * 1000)
            except PlaywrightTimeout:
                pass  # Trang có request nền; nội dung đang có vẫn có thể đọc.
            # Load replies through the public page UI. Threads places replies in
            # nested scroll containers on some layouts, so scrolling only window
            # was insufficient and often returned just the first 1-3 comments.
            selectors = load_selectors()
            html = page.content()
            try:
                _post, initial_comments = parse_post_page(html, selectors, require_comments=False)
                loaded_count = len(initial_comments)
            except ScrapeError:
                loaded_count = 0
            target = max(1, min(50, int(target_comments or 50)))
            if progress_callback:
                progress_callback({"phase": "pagination", "loaded_comments": loaded_count,
                                   "target_comments": target,
                                   "message": f"Đã mở bài; đang tải bình luận ({loaded_count}/{target})."})
            rounds = max(scrolls, min(36, target * 2))
            stable_rounds = 0
            previous_count = loaded_count
            for _ in range(rounds):
                # Click only visible controls that explicitly expand more replies.
                clicked = page.evaluate(r'''() => {
                  const normal = (value) => (value || '').replace(/\s+/g, ' ').trim();
                  const more = /^(see|view|show|load)\s+(more|previous)\s+(repl(?:y|ies)|comments?)(?:\s*\(.*\))?$/i;
                  const moreVi = /^(xem thêm|xem)\s+(câu trả lời|trả lời|bình luận)(?:\s*\(.*\))?$/i;
                  let clicked = 0;
                  for (const el of document.querySelectorAll('button,[role="button"],a,[tabindex="0"]')) {
                    const label = normal(el.innerText || el.getAttribute('aria-label') || el.title);
                    if (!label || label.length > 90 || el.dataset.threadsMoreClicked === '1') continue;
                    if (!more.test(label) && !moreVi.test(label)) continue;
                    const rect = el.getBoundingClientRect();
                    const style = getComputedStyle(el);
                    if (rect.width < 1 || rect.height < 1 || style.display === 'none' || style.visibility === 'hidden') continue;
                    el.dataset.threadsMoreClicked = '1';
                    el.click();
                    clicked += 1;
                    if (clicked >= 5) break;
                  }
                  const scrollables = [...document.querySelectorAll('*')].filter((el) => {
                    const style = getComputedStyle(el);
                    const rect = el.getBoundingClientRect();
                    return /(auto|scroll)/.test(style.overflowY) &&
                      el.scrollHeight > el.clientHeight + 100 && rect.width > 120 && rect.height > 100;
                  }).sort((a, b) => (b.scrollHeight - b.clientHeight) - (a.scrollHeight - a.clientHeight));
                  for (const el of scrollables.slice(0, 6)) el.scrollTop = el.scrollHeight;
                  const root = document.scrollingElement || document.documentElement;
                  root.scrollTop = root.scrollHeight;
                  window.scrollBy(0, Math.max(500, Math.floor(window.innerHeight * 0.85)));
                  return clicked;
                }''')
                time.sleep(max(0.35, min(delay_s, 2.0)))
                html = page.content()
                try:
                    _post, current_comments = parse_post_page(html, selectors, require_comments=False)
                    current_count = len(current_comments)
                except ScrapeError:
                    current_count = loaded_count
                if current_count >= target:
                    loaded_count = current_count
                    break
                if current_count > previous_count:
                    stable_rounds = 0
                elif clicked == 0:
                    stable_rounds += 1
                else:
                    stable_rounds = 0
                previous_count = current_count
                loaded_count = max(loaded_count, current_count)
                if progress_callback:
                    progress_callback({"phase": "pagination", "loaded_comments": loaded_count,
                                       "target_comments": target,
                                       "message": f"Đã tải {loaded_count}/{target} bình luận; đang tìm các bình luận có nhiều tim hơn."})
                # When Threads explicitly requires sign-in to reveal more replies,
                # additional scrolling cannot lawfully unlock those replies.
                body_text = page.locator('body').inner_text(timeout=3000).casefold()
                if 'log in to see more replies' in body_text or 'log in to view more replies' in body_text:
                    if stable_rounds >= 2:
                        break
                elif stable_rounds >= 5:
                    break
            return page.content()
        except PlaywrightTimeout:
            raise ScrapeError('TIMEOUT', f'Trang không tải xong trong {timeout_s:.0f} giây.') from None
        except ScrapeError:
            raise
        except Exception as exc:
            message = str(exc).replace('\n', ' ').strip()
            raise ScrapeError('BLOCKED', f'Không tải được trang Threads: {message[:240]}') from None
        finally:
            context.close()

    def __exit__(self, exc_type, exc, tb):
        try:
            if self._browser is not None:
                self._browser.close()
        finally:
            self._browser = None
            if self._playwright is not None:
                self._playwright.stop()
                self._playwright = None
        return False


def fetch_rendered_html(url: str, *, scrolls: int = 8, delay_s: float = 1.5,
                        timeout_s: float = 30.0, headless: bool = True,
                        target_comments: int = 50, progress_callback=None) -> str:
    """Mở trang công khai bằng Chromium, cuộn theo cấu hình rồi trả HTML đã render."""
    with RenderedBrowserSession(headless=headless) as session:
        return session.fetch(url, scrolls=scrolls, delay_s=delay_s, timeout_s=timeout_s,
                             target_comments=target_comments, progress_callback=progress_callback)


def search_url(keyword: str) -> str:
    """URL tìm kiếm Threads (dạng URL này là suy đoán, chưa kiểm chứng)."""
    return f'https://www.threads.com/search?q={quote(keyword)}&serp_type=default'


def scrape_post(url: str, *, max_comments: int = 7, sort: str = 'likes', min_likes: int = 0,
                fetch=fetch_rendered_html, selectors: dict | None = None,
                require_comments: bool = True, progress_callback=None) -> tuple[Post, list[Comment]]:
    clean = validate_threads_url(url)
    sel = selectors or load_selectors()
    post, comments = parse_post_page(
        # Fetch a broad public sample before ranking. Requesting exactly N items caused
        # the first N visible comments to win even when later pages had more likes.
        fetch(clean, target_comments=50, progress_callback=progress_callback), sel,
        require_comments=require_comments,
    )
    ranked = filter_and_rank(comments, max_comments, sort=sort, min_likes=min_likes)
    if require_comments and not ranked:
        raise ScrapeError('NO_COMMENTS',
                          f'Có {len(comments)} comment nhưng không comment nào đạt bộ lọc.')
    return dataclasses.replace(post, url=clean), ranked


def scrape_topic(keyword: str, *, min_interactions: int = 0, limit: int = MAX_SEARCH_RESULTS,
                 fetch=fetch_rendered_html, selectors: dict | None = None) -> list[SearchHit]:
    sel = selectors or load_selectors()
    hits = parse_search_page(fetch(search_url(keyword)), sel)
    kept = [h for h in hits if h.likes + h.replies >= min_interactions]
    if not kept:
        raise ScrapeError('NO_RESULTS', 'Có bài nhưng không bài nào đạt mức tương tác yêu cầu.')
    return kept[:min(limit, MAX_SEARCH_RESULTS)]


@dataclass
class RankedPost:
    post: Post
    comments: list[Comment]
    score: int


@dataclass
class RankResult:
    ranked: list[RankedPost]                       # điểm cao đến thấp
    failed: list[tuple[str, ScrapeError]]          # link không đọc được, kèm mã lý do
    skipped: int                                   # số link vượt giới hạn mỗi lần nên không xử lý


def rank_posts(urls: list[str], *, max_comments: int = 7, sort: str = 'likes', min_likes: int = 0,
               delay_s: float = 2.0, limit: int = MAX_LINKS, fetch=fetch_rendered_html,
               selectors: dict | None = None, sleep=time.sleep, progress_callback=None) -> RankResult:
    """Cào từng link bài (không đăng nhập) rồi xếp hạng theo tim + REPLY_WEIGHT x trả lời của bài gốc.
    Một link lỗi không làm hỏng cả lượt: nó được ghi vào failed kèm mã lý do."""
    # Start one Chromium process for the whole default live batch, instead of
    # relaunching it for every URL. Custom fetch callables remain fully testable.
    if fetch is fetch_rendered_html:
        with RenderedBrowserSession() as session:
            return rank_posts(
                urls, max_comments=max_comments, sort=sort, min_likes=min_likes,
                delay_s=delay_s, limit=limit, fetch=session.fetch,
                selectors=selectors, sleep=sleep, progress_callback=progress_callback,
            )
    sel = selectors or load_selectors()
    seen: set[str] = set()
    todo: list[str] = []
    failed: list[tuple[str, ScrapeError]] = []
    for raw in urls:
        try:
            clean = validate_threads_url(raw)
        except ScrapeError as e:
            failed.append((raw, e))
            continue
        if clean not in seen:
            seen.add(clean)
            todo.append(clean)
    skipped = max(0, len(todo) - limit)
    batch = todo[:limit]
    ranked: list[RankedPost] = []
    if progress_callback:
        progress_callback({'phase': 'scraping', 'completed': 0, 'total': len(batch), 'percent': 0,
                           'current_url': '', 'message': f'{len(batch)} link hợp lệ; mỗi bài sẽ rà tối đa 50 bình luận công khai.'})
    for i, u in enumerate(batch):
        if i:
            sleep(delay_s)
        if progress_callback:
            progress_callback({'phase': 'scraping', 'completed': i, 'total': len(batch),
                               'percent': min(94, int(i / max(1, len(batch)) * 94)),
                               'current_url': u, 'message': f'Đang đọc bài {i + 1}/{len(batch)} và tìm bình luận nhiều tim.'})
        def report_comment_progress(detail, index=i, total=len(batch), current_url=u):
            if not progress_callback:
                return
            loaded = max(0, int(detail.get("loaded_comments", 0) or 0))
            target = max(1, int(detail.get("target_comments", 50) or 50))
            fraction = min(1.0, loaded / target)
            overall = min(94, int(((index + 0.9 * fraction) / max(1, total)) * 94))
            progress_callback({
                "phase": "scraping", "completed": index, "total": total,
                "percent": overall, "current_url": current_url,
                "message": detail.get("message", "Đang tải bình luận…"),
            })

        try:
            post, comments = scrape_post(u, max_comments=max_comments, sort=sort, min_likes=min_likes,
                                         fetch=fetch, selectors=sel, require_comments=False,
                                         progress_callback=report_comment_progress)
        except ScrapeError as e:
            failed.append((u, e))
        else:
            ranked.append(RankedPost(post, comments, post.likes + REPLY_WEIGHT * post.replies))
        if progress_callback:
            progress_callback({'phase': 'scraping', 'completed': i + 1, 'total': len(batch),
                               'percent': int((i + 1) / max(1, len(batch)) * 94),
                               'current_url': u, 'message': f'Đã xử lý {i + 1}/{len(batch)} link; đang giữ bình luận có nhiều tim nhất trước.'})
    if progress_callback:
        progress_callback({'phase': 'ranking', 'completed': len(batch), 'total': len(batch), 'percent': 97,
                           'current_url': '', 'message': 'Đang sắp xếp bình luận theo tim từ cao xuống thấp.'})
    ranked.sort(key=lambda r: r.score, reverse=True)
    result = RankResult(ranked, failed, skipped)
    if progress_callback:
        progress_callback({'phase': 'done', 'completed': len(batch), 'total': len(batch), 'percent': 100,
                           'current_url': '', 'message': 'Đã hoàn tất thu thập và xếp hạng.'})
    return result
