import unicodedata

from .errors import ScrapeError
from .models import Comment, SearchHit

REPLY_WEIGHT = 3


def _norm(text: str) -> str:
    return ' '.join(unicodedata.normalize('NFC', text).split())


def filter_and_rank(comments: list[Comment], max_comments: int, sort: str = 'likes',
                    min_likes: int = 0, min_chars: int = 3) -> list[Comment]:
    """Bỏ trùng và comment quá ngắn, lọc theo tim, sắp xếp, cắt còn max_comments.
    Trả đúng số thật có được, không độn thêm."""
    if sort not in ('likes', 'newest'):
        raise ValueError(f'sort không hợp lệ: {sort}')
    seen: set[tuple[str, str]] = set()
    kept: list[Comment] = []
    for cm in comments:
        text = _norm(cm.text)
        key = (cm.username, text.casefold())
        if len(text) < min_chars or cm.likes < min_likes or key in seen:
            continue
        seen.add(key)
        kept.append(cm)
    if sort == 'likes':
        kept.sort(key=lambda x: x.likes, reverse=True)
    else:
        dated = sorted((x for x in kept if x.posted_at), key=lambda x: x.posted_at, reverse=True)
        kept = dated + [x for x in kept if not x.posted_at]
    return kept[:max_comments]


def best_hit(hits: list[SearchHit]) -> SearchHit:
    """Bài có likes + REPLY_WEIGHT * replies cao nhất; hoà thì lấy bài đứng trước."""
    if not hits:
        raise ScrapeError('NO_RESULTS', 'Không có bài nào để chọn.')
    return max(hits, key=lambda h: h.likes + REPLY_WEIGHT * h.replies)
