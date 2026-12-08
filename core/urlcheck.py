from urllib.parse import urlsplit

from .errors import ScrapeError

ALLOWED_HOSTS = frozenset({'threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'})


def validate_threads_url(url: str) -> str:
    """Trả URL https chuẩn hoá (bỏ query và fragment) hoặc ném BAD_URL."""
    try:
        parts = urlsplit((url or '').strip())
        host = parts.hostname
    except ValueError:
        raise ScrapeError('BAD_URL', 'Đường dẫn không hợp lệ.') from None
    if parts.scheme != 'https' or host not in ALLOWED_HOSTS:
        raise ScrapeError('BAD_URL', 'Chỉ nhận link https của Threads (threads.com hoặc threads.net).')
    return f'https://{host}{parts.path}'
