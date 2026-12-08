"""CLI cào Threads (M0). Báo đúng số liệu thật; thất bại thì báo mã lỗi, không in dữ liệu."""
import argparse
import dataclasses
import json
import os
import sys
from datetime import datetime
from pathlib import Path
from urllib.parse import urlsplit

from core.errors import ScrapeError
from core.ranking import best_hit
from core.scraper import fetch_rendered_html, rank_posts, scrape_post, scrape_topic, search_url

ROOT = Path(__file__).resolve().parent
LOG_PATH = Path(os.environ.get('THREADVIRAL_LOG') or ROOT / 'logs' / 'scrape.log')
DEFAULT_DUMP_DIR = ROOT / 'fixtures_captured'


def _build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog='scrape_cli', description='Cào bài và comment Threads công khai (không đăng nhập).')
    sub = ap.add_subparsers(dest='cmd', required=True)
    common = argparse.ArgumentParser(add_help=False)
    common.add_argument('--json', action='store_true', help='in kết quả dạng JSON')
    common.add_argument('--dump-html', action='store_true', help='lưu HTML thô vừa lấy để chẩn đoán')
    common.add_argument('--dump-dir', default=str(DEFAULT_DUMP_DIR))
    p = sub.add_parser('post', parents=[common], help='cào một link bài')
    p.add_argument('url')
    p.add_argument('--max', type=int, default=7, dest='max_comments')
    p.add_argument('--sort', choices=['likes', 'newest'], default='likes')
    p.add_argument('--min-likes', type=int, default=0)
    k = sub.add_parser('pick', parents=[common], help='cào danh sách link rồi chọn bài hay nhất')
    k.add_argument('urls', nargs='*', help='các link bài Threads')
    k.add_argument('--file', help='file .txt, mỗi dòng một link (bỏ dòng trống và dòng bắt đầu bằng #)')
    k.add_argument('--max', type=int, default=7, dest='max_comments')
    k.add_argument('--sort', choices=['likes', 'newest'], default='likes')
    k.add_argument('--min-likes', type=int, default=0)
    k.add_argument('--delay', type=float, default=2.0, help='giây nghỉ giữa hai link')
    s = sub.add_parser('search', parents=[common], help='tìm bài theo chủ đề')
    s.add_argument('keyword')
    s.add_argument('--min-interactions', type=int, default=0)
    s.add_argument('--best', action='store_true', help='chỉ in bài hay nhất')
    return ap


def _host(url: str) -> str:
    try:
        return urlsplit(url).hostname or ''
    except ValueError:  # link hỏng: để scrape_post báo BAD_URL, không làm CLI văng traceback
        return ''


def _log(kind: str, result: str, host: str) -> None:
    try:
        LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
        with LOG_PATH.open('a', encoding='utf-8') as f:
            f.write(f'{datetime.now().isoformat(timespec="seconds")}\t{kind}\t{result}\t{host}\n')
    except OSError:
        pass  # nhật ký hỏng không được làm hỏng lệnh chính


def _dumping(fetch, kind: str, dump_dir: str):
    def wrapped(url, **kw):
        html = fetch(url, **kw)
        out = Path(dump_dir)
        out.mkdir(parents=True, exist_ok=True)
        name = f'{datetime.now().strftime("%Y%m%d-%H%M%S-%f")}-{kind}.html'
        (out / name).write_text(html, encoding='utf-8')
        print(f'Đã lưu HTML thô: {out / name}', file=sys.stderr)
        return html
    return wrapped


def _show_post(post, comments, requested: int, as_json: bool) -> None:
    if as_json:
        print(json.dumps({'post': dataclasses.asdict(post), 'comments': [dataclasses.asdict(c) for c in comments],
                          'requested': requested, 'returned': len(comments)}, ensure_ascii=False, indent=2))
        return
    print(f'Bài gốc @{post.username} (tim {post.likes}, trả lời {post.replies}):\n{post.text}\n')
    for i, c in enumerate(comments, 1):
        print(f'#{i} @{c.username} (tim {c.likes}): {c.text}\n')
    print(f'Lấy được {len(comments)}/{requested} comment')


def _show_hits(hits, best: bool, as_json: bool) -> None:
    if best:
        hits_to_show, header = [best_hit(hits)], f'Chọn bài hay nhất trong {len(hits)} bài tìm được.'
    else:
        hits_to_show, header = hits, f'Tìm thấy {len(hits)} bài'
    if as_json:
        print(json.dumps({'found': len(hits), 'hits': [dataclasses.asdict(h) for h in hits_to_show]}, ensure_ascii=False, indent=2))
        return
    print(header)
    for i, h in enumerate(hits_to_show, 1):
        print(f'{i}. @{h.username} (tim {h.likes}, trả lời {h.replies}) {h.url}\n   {h.excerpt}')


def _read_links(args) -> list[str]:
    links = list(args.urls)
    if args.file:
        for line in Path(args.file).read_text(encoding='utf-8-sig').splitlines():
            line = line.strip()
            if line and not line.startswith('#'):
                links.append(line)
    return links


def _show_pick(result, requested: int, as_json: bool) -> None:
    best = result.ranked[0]
    if as_json:
        print(json.dumps({
            'ranking': [{'url': r.post.url, 'username': r.post.username, 'likes': r.post.likes,
                         'replies': r.post.replies, 'score': r.score} for r in result.ranked],
            'failed': [{'url': u, 'code': e.code, 'message': e.message} for u, e in result.failed],
            'skipped': result.skipped, 'requested': requested, 'returned': len(best.comments),
            'best': {'post': dataclasses.asdict(best.post), 'comments': [dataclasses.asdict(c) for c in best.comments]},
        }, ensure_ascii=False, indent=2))
        return
    print(f'Xếp hạng {len(result.ranked)} bài (điểm = tim + 3 x trả lời):')
    for i, r in enumerate(result.ranked, 1):
        print(f'{i}. @{r.post.username} (tim {r.post.likes}, trả lời {r.post.replies}, điểm {r.score}) {r.post.url}')
    print(f'\nBài được chọn: @{best.post.username}\n')
    _show_post(best.post, best.comments, requested, False)


def main(argv: list[str], *, fetch=fetch_rendered_html) -> int:
    args = _build_parser().parse_args(argv)
    kind = args.cmd
    if args.dump_html:
        fetch = _dumping(fetch, kind, args.dump_dir)
    host = _host(args.url if kind == 'post' else 'https://www.threads.com/' if kind == 'pick' else search_url(args.keyword))
    try:
        if kind == 'pick':
            links = _read_links(args)
            if not links:
                raise ScrapeError('BAD_URL', 'Chưa có link nào. Dán link sau lệnh pick hoặc dùng --file.')
            result = rank_posts(links, max_comments=args.max_comments, sort=args.sort, min_likes=args.min_likes,
                                delay_s=args.delay, fetch=fetch)
            for u, e in result.failed:
                print(f'LỖI {e.code}: {u} - {e.message}', file=sys.stderr)
            if result.skipped:
                print(f'Chỉ xử lý 20 link đầu, bỏ qua {result.skipped} link.', file=sys.stderr)
            if not result.ranked:
                raise result.failed[0][1]
            _show_pick(result, args.max_comments, args.json)
        elif kind == 'post':
            post, comments = scrape_post(args.url, max_comments=args.max_comments, sort=args.sort,
                                         min_likes=args.min_likes, fetch=fetch)
            _show_post(post, comments, args.max_comments, args.json)
        else:
            hits = scrape_topic(args.keyword, min_interactions=args.min_interactions, fetch=fetch)
            _show_hits(hits, args.best, args.json)
    except ScrapeError as e:
        print(f'LỖI {e.code}: {e.message}', file=sys.stderr)
        _log(kind, e.code, host)
        return 2
    except Exception as e:  # noqa: BLE001 - lỗi ngoài dự kiến (vd Chromium chưa cài) vẫn phải báo gọn
        print(f'LỖI KHÁC: {type(e).__name__}: {e}', file=sys.stderr)
        _log(kind, 'OTHER', host)
        return 2
    _log(kind, 'OK', host)
    return 0


if __name__ == '__main__':
    for stream in (sys.stdout, sys.stderr):
        stream.reconfigure(encoding='utf-8', errors='replace')  # tránh lỗi mã hoá trên cmd Windows
    sys.exit(main(sys.argv[1:]))
