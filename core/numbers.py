import re

_PATTERN = re.compile(r'^([\d.,]+)\s*([KkMm]?)$')
_MULTIPLIER = {'': 1, 'k': 1_000, 'm': 1_000_000}


def parse_count(s: str | None) -> int:
    """Đọc số kiểu Threads: '98', '1,234', '5,2K', '1.2K', '2M'. Rỗng hoặc None là 0."""
    if s is None or not s.strip():
        return 0
    m = _PATTERN.match(s.strip())
    if not m:
        raise ValueError(f'không đọc được số: {s!r}')
    digits, suffix = m.group(1), m.group(2).lower()
    if not suffix:
        return int(digits.replace(',', '').replace('.', ''))
    # Có hậu tố K/M: dấu , hoặc . cuối cùng là dấu thập phân, các dấu trước là ngăn nghìn.
    last = max(digits.rfind(','), digits.rfind('.'))
    if last == -1:
        whole, frac = digits, '0'
    else:
        whole = digits[:last].replace(',', '').replace('.', '')
        frac = digits[last + 1:] or '0'
    return int(round(float(f'{whole or 0}.{frac}') * _MULTIPLIER[suffix]))
