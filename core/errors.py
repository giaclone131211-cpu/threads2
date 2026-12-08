"""Mã lỗi cào dữ liệu. Mọi thất bại phải mang một mã lý do rõ ràng."""

CODES = frozenset({
    'BAD_URL', 'PRIVATE', 'BLOCKED', 'NO_COMMENTS',
    'NO_RESULTS', 'TIMEOUT', 'LOGIN_WALL', 'PARSE_FAILED',
})


class ScrapeError(Exception):
    def __init__(self, code: str, message: str):
        if code not in CODES:
            raise ValueError(f'mã lỗi không hợp lệ: {code}')
        super().__init__(message)
        self.code = code
        self.message = message
