#!/usr/bin/env python3
"""大会アイコンを R2 に置く (2026-09-30〜)。

smash_database の tournament_images.jsonl (大会 ID → start.gg のアイコン URL) を読み、まだ取っていない大会の
アイコンを start.gg から元解像度のままダウンロードして R2 に置く。

R2 の置き方 (中身で重複をまとめる。シリーズ大会は同じ画像を大会ごとに上げ直すので、中身が違うのは半分以下):
  r2:spsp-data/images/tournament/h/<MD5>.<拡張子>   画像。同じ中身は 1 つだけ。Cache-Control は immutable
  r2:spsp-data/images/tournament/index.json         対応表 {"<大会 ID>": {"file": "h/<MD5>.<拡張子>", "src": "<start.gg のファイル名>"}}
公開 URL は https://data.spsp.games/images/tournament/<file>。フロントは index.json で大会 ID から引く。

一覧に並べる用の縮小版 (2026-10-27〜。元画像は平均 200 KB あり、40px で並べるには重い):
  r2:spsp-data/images/tournament/t/<MD5>.webp       長い辺 THUMB_PX の WebP。h/ と同じ MD5 (元画像の中身) の名前。immutable
  r2:spsp-data/images/tournament/events.json        部門 ID → 縮小版 {"v":1,"files":["t/<MD5>.webp",…],"e":{"<部門 ID>":<files の位置>}}
  プレイヤーのデータは部門 ID しか持たないので、部門 ID で引ける表にする (大会 ID → 部門は smash_database の tournaments.jsonl)。
  縮小版が無い元画像は毎回作る (初回は全部。--thumb-limit で 1 回の数を絞れる)。表は毎回書き直す。

- 取り直すのは、対応表に無い大会と、start.gg のファイル名 (src) が変わった大会 (= 主催者が差し替えた) だけ。
  アイコンが消えた大会は対応表から外す。対応表は画像を送り終えてから書く (指す先が無い行を作らない)。
- 使われなくなった画像は消さない。
- 画像は smash_database には入れない (URL だけ)。画像なしでデータを使う人は何もしなくてよい。
- ダウンロードに失敗したものは数えて表示する。失敗があっても終了コードは 0。rclone の失敗は 1 (対応表は書かない)。
  - 403 / 404 / 410 と縮小版を作れない画像 (= 同じ URL では何度試しても同じ) は failed.json に URL のファイル名と日時を
    覚え、RETRY_DAYS 日は試さない。主催者が差し替えれば URL が変わるのですぐ試す。取れたら failed.json から消す。
  - それ以外 (5xx・接続の失敗) は覚えず、次回また試す。
  r2:spsp-data/images/tournament/failed.json  {"<大会 ID>": {"src": "<start.gg のファイル名>", "reason": "HTTP 403", "at": "<UTC>"}}
- index.json・events.json・failed.json は中身が変わったときだけ書く (15 分ごとに動くので、同じものを置き直さない)。

縮小版だけのモード (--thumbs-only、北米用。2026-11-01〜):
  元画像は R2 に置かず、落としたその場で縮小版 (t/) を作って送る。北米は大会が 15 万あり、元画像を全部置くと 30 GB 近くになるため。
  対応表の file は日本と同じ形 (h/<MD5>.<拡張子>、元画像の中身の MD5) だが、h/ には何も無い。縮小版が同じ MD5 なら使い回す。
  置き場は地域ごとに分ける (北米 = images/tournament/na/、--dest で指定)。

使い方:
  .venv/bin/python deploy/sync_tournament_images.py [--index smash_db_tournament/data/startgg/Japan/tournament_images.jsonl]
      [--limit N] [--workers 4] [--dry-run] [--thumbs-only --dest r2:spsp-data/images/tournament/na]
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit

import requests

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from spsp import index_table  # noqa: E402  (tournaments.jsonl / tournament_images.jsonl は <名前>/<n>.jsonl に分割されていることがある)
DEFAULT_INDEX = ROOT / 'smash_db_tournament/data/startgg/Japan/tournament_images.jsonl'
DEFAULT_DEST = f"r2:{os.environ.get('R2_BUCKET', 'spsp-data')}/images/tournament"
MANIFEST = 'index.json'
EVENTS = 'events.json'
FAILED = 'failed.json'
RETRY_DAYS = 7   # 同じ URL で 403/404/410 だった大会を、次に試すまでの日数
THUMB_PX = 96    # 表示は 40〜48px。高解像度の画面で 2 倍
MAX_BYTES = 10 * 1024 * 1024   # これより大きい画像は取らない (細工した巨大ファイルでビルドを止めさせない)
HIVEE_ID_BASE = 100_000_000   # Hivee (hivee.jp) の大会 ID (smash_database の hivee_events.ID_BASE)。これ以上は Hivee の大会
HIVEE_PX = 512                # Hivee の大会のアイコンは、この大きさまでの WebP に描き直してから置く
BATCH = 200   # この件数ごとに R2 へ送り、対応表を書く (途中で止まっても送った分は残る)


def rclone_bin() -> str:
    r = os.environ.get('RCLONE') or str(Path.home() / 'bin/rclone')
    return r if os.access(r, os.X_OK) else (shutil.which('rclone') or r)


def rclone(args: list[str], **kw) -> subprocess.CompletedProcess:
    # rclone は Go 製。ConoHa のスレッド上限に当たらないよう OS スレッドを 1 本に
    return subprocess.run([rclone_bin(), *args], env={**os.environ, 'GOMAXPROCS': os.environ.get('GOMAXPROCS', '1')}, **kw)


def src_name(url: str) -> str:
    """start.gg のファイル名 (?ehk=… は除く)。差し替えられると変わる。"""
    return os.path.basename(urlsplit(url).path)


def load_index(path: Path) -> dict[int, str | None]:
    """tournament_images.jsonl (tournament_images/<n>.jsonl に分割されていても同じ)。"""
    out = {}
    for line in index_table.iter_lines(path):
        if line.strip():
            rec = json.loads(line)
            out[int(rec['tournament_id'])] = rec.get('url')
    return out


def read_text(dest: str, name: str) -> str:
    """R2 の小さなファイルの中身 (無ければ '')。"""
    p = rclone(['cat', f'{dest}/{name}'], capture_output=True, text=True)
    if p.returncode != 0:
        if 'not found' in p.stderr.lower():
            return ''
        raise SystemExit(f"ERROR: {dest}/{name} を読めない: {p.stderr.strip()[:300]}")
    return p.stdout


def load_manifest(dest: str) -> dict[str, dict]:
    text = read_text(dest, MANIFEST)
    return json.loads(text) if text.strip() else {}


def put_text(dest: str, name: str, text: str, tmp: Path, headers: list[str], what: str) -> None:
    f = tmp / name
    f.write_text(text, encoding='utf-8')
    p = rclone(['copyto', str(f), f'{dest}/{name}', '--s3-no-check-bucket', *headers])
    if p.returncode != 0:
        raise SystemExit(f"ERROR: {what}を書けない (rc={p.returncode})")


# 同じ URL で試しても変わらない失敗 (覚えておいて RETRY_DAYS 日は試さない)
def permanent(reason: str | None) -> bool:
    return bool(reason) and (reason in ('HTTP 403', 'HTTP 404', 'HTTP 410', '大きすぎる', 'リダイレクト')
                             or reason.startswith('縮小版を作れない') or reason.startswith('画像として読めない'))


def is_hivee(tid: int) -> bool:
    return int(tid) >= HIVEE_ID_BASE


def recently_failed(failed: dict, tid: int, url: str, now: dt.datetime) -> bool:
    row = failed.get(str(tid))
    if not row or row.get('src') != src_name(url):
        return False
    try:
        at = dt.datetime.fromisoformat(row['at'])
    except (KeyError, TypeError, ValueError):
        return False
    return now - at < dt.timedelta(days=RETRY_DAYS)


def failed_text(failed: dict) -> str:
    return json.dumps(dict(sorted(failed.items(), key=lambda kv: int(kv[0]))), ensure_ascii=False, separators=(',', ':'))


def list_hashed(dest: str) -> set[str]:
    p = rclone(['lsf', '--files-only', f'{dest}/h'], capture_output=True, text=True)
    if p.returncode != 0:
        if 'not found' in p.stderr.lower():
            return set()
        raise SystemExit(f"ERROR: rclone lsf {dest}/h に失敗: {p.stderr.strip()[:300]}")
    return {f"h/{l.strip()}" for l in p.stdout.splitlines() if l.strip()}


def download(session: requests.Session, url: str, follow: bool = True) -> tuple[bytes | None, str | None]:
    """(中身, None) か (None, 失敗の理由)。MAX_BYTES を超えるものは途中でやめる。
    follow=False (Hivee の大会): リダイレクトを追わない (主催者が決める URL から別の場所を読みに行かせない)。"""
    reason = '?'
    for attempt in range(3):
        try:
            with session.get(url, timeout=60, stream=True, allow_redirects=follow) as r:
                if r.is_redirect:
                    return None, 'リダイレクト'
                if r.status_code in (403, 404, 410):
                    return None, f"HTTP {r.status_code}"
                if r.status_code == 200:
                    if int(r.headers.get('Content-Length') or 0) > MAX_BYTES:
                        return None, '大きすぎる'
                    buf = bytearray()
                    for chunk in r.iter_content(65536):
                        buf += chunk
                        if len(buf) > MAX_BYTES:
                            return None, '大きすぎる'
                    if buf:
                        return bytes(buf), None
            reason = f"HTTP {r.status_code}"
        except requests.RequestException as e:
            reason = type(e).__name__
        time.sleep(2 * (attempt + 1))
    return None, reason


def fetch_one(session: requests.Session, url: str, thumbs_only: bool, hivee: bool = False
              ) -> tuple[bytes | None, bytes | None, str | None]:
    """(元画像, 縮小版 (thumbs_only のときだけ), 失敗の理由)。縮小版も並列の中で作る (北米の初回は 10 万枚を超える)。
    hivee: Hivee の大会 (アイコンの URL は Hivee のコミュニティの主催者が決める)。取ったものをそのまま置かず、画像として
    読めたものだけを WebP に描き直して元画像の代わりにする (SVG・HTML などを data.spsp.games から配信させない)。"""
    body, reason = download(session, url, follow=not hivee)
    if body is not None and hivee:
        try:
            body = redraw(body)
        except Exception as e:
            return None, None, f"画像として読めない ({type(e).__name__})"
    if body is None or not thumbs_only:
        return body, None, reason
    try:
        return body, make_thumb(body), None
    except Exception as e:   # 壊れた画像・対応外の形式
        return None, None, f"縮小版を作れない ({type(e).__name__})"


def write_manifest(manifest: dict, dest: str, tmp: Path) -> None:
    text = json.dumps(dict(sorted(manifest.items(), key=lambda kv: int(kv[0]))), ensure_ascii=False, separators=(',', ':'))
    put_text(dest, MANIFEST, text, tmp, ['--header-upload', 'Cache-Control: public, max-age=300'], '対応表')


def thumb_of(file: str) -> str:
    """h/<MD5>.<ext> → t/<MD5>.webp"""
    return 't/' + os.path.splitext(file[2:])[0] + '.webp'


def redraw(body: bytes, px: int = HIVEE_PX) -> bytes:
    """画像を長い辺 px までの WebP に描き直す (PNG・JPEG・GIF・WebP だけ。それ以外は例外)。"""
    from PIL import Image
    import io
    with Image.open(io.BytesIO(body)) as im:
        if im.format not in ('PNG', 'JPEG', 'GIF', 'WEBP'):
            raise ValueError(im.format)
        if im.width * im.height > 40_000_000:      # 縦横の大きさだけ大きい細工した画像 (展開でメモリを使い切らせない)
            raise ValueError('too many pixels')
        im.seek(0)
        im = im.convert('RGBA')
        im.thumbnail((px, px), Image.LANCZOS)
        out = io.BytesIO()
        im.save(out, 'WEBP', quality=85, method=4)
        return out.getvalue()


def make_thumb(body: bytes) -> bytes:
    from PIL import Image   # 縮小版を作るときだけ (requirements にある)
    import io
    with Image.open(io.BytesIO(body)) as im:
        im.seek(0)   # アニメーション GIF は最初のコマ
        im = im.convert('RGBA')
        im.thumbnail((THUMB_PX, THUMB_PX), Image.LANCZOS)
        out = io.BytesIO()
        im.save(out, 'WEBP', quality=82, method=4)
        return out.getvalue()


def list_dir(dest: str, sub: str) -> set[str]:
    p = rclone(['lsf', '--files-only', f'{dest}/{sub}'], capture_output=True, text=True)
    if p.returncode != 0:
        if 'not found' in p.stderr.lower() or 'directory not found' in p.stderr.lower():
            return set()
        raise SystemExit(f"ERROR: rclone lsf {dest}/{sub} に失敗: {p.stderr.strip()[:300]}")
    return {f"{sub}/{l.strip()}" for l in p.stdout.splitlines() if l.strip()}


def sync_thumbs(manifest: dict, dest: str, limit: int | None) -> int:
    """縮小版が無い元画像を R2 から落として縮小版を置く。置いた数を返す。失敗した画像は飛ばす (次回また)。"""
    have = list_dir(dest, 't')
    todo = sorted({row['file'] for row in manifest.values() if thumb_of(row['file']) not in have})
    if limit is not None:
        todo = todo[:limit]
    made, bad = 0, 0
    for i in range(0, len(todo), BATCH):
        batch = todo[i:i + BATCH]
        with tempfile.TemporaryDirectory(prefix='spsp_thumb_') as tmp:
            tmp = Path(tmp)
            (tmp / 'list').write_text(''.join(f[2:] + '\n' for f in batch), encoding='utf-8')
            p = rclone(['copy', f'{dest}/h', str(tmp / 'h'), '--files-from', str(tmp / 'list'), '--s3-no-check-bucket',
                        '--transfers', '8'])
            if p.returncode != 0:
                print(f"WARN: 元画像を落とせない (rc={p.returncode}) — 縮小版は次回", file=sys.stderr)
                return made
            (tmp / 't').mkdir()
            for f in batch:
                src = tmp / f
                try:
                    (tmp / thumb_of(f)).write_bytes(make_thumb(src.read_bytes()))
                except Exception as e:   # 壊れた画像・対応外の形式
                    bad += 1
                    print(f"  縮小版を作れない {f}: {type(e).__name__}")
            n = sum(1 for _ in (tmp / 't').iterdir())
            if n:
                p = rclone(['copy', str(tmp / 't'), f'{dest}/t', '--s3-no-check-bucket', '--transfers', '8',
                            '--header-upload', 'Cache-Control: public, max-age=31536000, immutable',
                            '--header-upload', 'Content-Type: image/webp'])
                if p.returncode != 0:
                    print(f"WARN: 縮小版を送れない (rc={p.returncode})", file=sys.stderr)
                    return made
            made += n
        print(f"[images] 縮小版 {min(i + BATCH, len(todo))}/{len(todo)} (作った {made}、作れない {bad})", flush=True)
    return made


def write_events(manifest: dict, tournaments: Path, dest: str, thumbs_only: bool = False) -> None:
    """部門 ID → 縮小版の表 (縮小版がある大会だけ)。
    thumbs_only は縮小版を送ってから対応表に足すので、対応表にある大会には縮小版がある (t/ の一覧は取らない)。"""
    if not index_table.exists(tournaments):
        print(f"[images] {tournaments} が無い — 部門の表は書かない")
        return
    have = {thumb_of(row['file']) for row in manifest.values()} if thumbs_only else list_dir(dest, 't')
    files: list[str] = []
    pos: dict[str, int] = {}
    ev: dict[str, int] = {}
    for line in index_table.iter_lines(tournaments):
        if not line.strip():
            continue
        rec = json.loads(line)
        row = manifest.get(str(rec.get('tournament_id')))
        if not row or thumb_of(row['file']) not in have:
            continue
        t = thumb_of(row['file'])
        if t not in pos:
            pos[t] = len(files)
            files.append(t)
        for e in rec.get('events') or []:
            if e.get('event_id') is not None:
                ev[str(e['event_id'])] = pos[t]
    text = json.dumps({'v': 1, 'files': files, 'e': dict(sorted(ev.items(), key=lambda kv: int(kv[0])))},
                      separators=(',', ':'))
    if text == read_text(dest, EVENTS):
        print(f"[images] 部門の表: {len(ev)} 部門 / 縮小版 {len(files)} 枚 (変わらないので書かない)")
        return
    with tempfile.TemporaryDirectory(prefix='spsp_img_') as tmp:
        put_text(dest, EVENTS, text, Path(tmp), ['--header-upload', 'Cache-Control: public, max-age=300',
                                                 '--header-upload', 'Content-Type: application/json'], '部門の表')
    print(f"[images] 部門の表: {len(ev)} 部門 / 縮小版 {len(files)} 枚")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--index', type=Path, default=DEFAULT_INDEX)
    ap.add_argument('--dest', default=DEFAULT_DEST)
    ap.add_argument('--limit', type=int, default=None, help='今回取る最大件数')
    ap.add_argument('--workers', type=int, default=int(os.environ.get('SPSP_IMG_WORKERS', '4')))
    ap.add_argument('--dry-run', action='store_true', help='取る件数を数えるだけ')
    ap.add_argument('--thumb-limit', type=int, default=None, help='今回作る縮小版の最大数 (初回の一括作成を分けるとき)')
    ap.add_argument('--tournaments', type=Path, default=None, help='大会 → 部門 (既定: --index と同じ場所の tournaments.jsonl)')
    ap.add_argument('--thumbs-only', action='store_true', help='元画像を置かず縮小版だけ (北米)')
    args = ap.parse_args()

    if not index_table.exists(args.index):
        print(f"[images] {args.index} が無い — 何もしない (smash_database が大会アイコンを記録する前の版)")
        return 0
    index = load_index(args.index)
    manifest = load_manifest(args.dest)
    # アイコンが消えた大会 (url が null) は対応表から外す
    removed = [t for t, url in index.items() if url is None and str(t) in manifest]
    for t in removed:
        del manifest[str(t)]
    failed_prev = read_text(args.dest, FAILED)
    failed_memo: dict[str, dict] = json.loads(failed_prev) if failed_prev.strip() else {}
    # 対応表に入った大会・アイコンが消えた大会・URL が変わった大会の記録は要らない
    for t in [t for t, row in failed_memo.items()
              if t in manifest or not index.get(int(t)) or row.get('src') != src_name(index[int(t)])]:
        del failed_memo[t]
    now = dt.datetime.now(dt.timezone.utc)
    want = [(t, url) for t, url in sorted(index.items())
            if url and manifest.get(str(t), {}).get('src') != src_name(url)]
    todo = [(t, url) for t, url in want if not recently_failed(failed_memo, t, url, now)]
    print(f"[images] アイコンあり {sum(1 for u in index.values() if u)} 大会 / 対応表 {len(manifest)} / "
          f"取る {len(todo)} / 外す {len(removed)} / 前に取れなかったので今回は試さない {len(want) - len(todo)}", flush=True)
    if args.limit is not None:
        todo = todo[:args.limit]
    if args.dry_run:
        return 0
    if not todo:
        with tempfile.TemporaryDirectory(prefix='spsp_img_') as tmp:
            if removed:
                write_manifest(manifest, args.dest, Path(tmp))
            save_failed(failed_memo, failed_prev, args.dest, Path(tmp))
        return finish(manifest, args)

    # thumbs_only: 置いてあるかどうかは縮小版 (t/) で見る
    have = {('h/' + os.path.basename(t)[:-len('.webp')]) for t in list_dir(args.dest, 't')} if args.thumbs_only \
        else list_hashed(args.dest)
    uploaded, reused, failed = 0, 0, []
    session = requests.Session()
    session.headers['User-Agent'] = 'spsp-ranking (https://spsp.games)'
    for i in range(0, len(todo), BATCH):
        batch = todo[i:i + BATCH]
        with tempfile.TemporaryDirectory(prefix='spsp_img_') as tmp:
            stage = Path(tmp) / 'h'
            stage.mkdir()
            with ThreadPoolExecutor(max_workers=args.workers) as ex:
                results = list(ex.map(lambda it: fetch_one(session, it[1], args.thumbs_only, is_hivee(it[0])), batch))
            new_rows, staged = {}, 0
            for (tid, url), (body, thumb, reason) in zip(batch, results):
                if body is None:
                    failed.append((tid, url, reason))
                    if permanent(reason):
                        failed_memo[str(tid)] = {'src': src_name(url), 'reason': reason, 'at': now.isoformat(timespec='seconds')}
                    continue
                failed_memo.pop(str(tid), None)
                ext = '.webp' if is_hivee(tid) else (os.path.splitext(src_name(url))[1].lower() or '.img')   # Hivee は描き直した WebP
                file = f"h/{hashlib.md5(body).hexdigest()}{ext}"
                # thumbs_only は縮小版の名前 (拡張子なしの MD5) で重複を見る
                key = os.path.splitext(file)[0] if args.thumbs_only else file
                out = stage / (thumb_of(file)[2:] if args.thumbs_only else file[2:])
                if key in have or out.exists():
                    reused += 1
                else:
                    out.write_bytes(thumb if args.thumbs_only else body)
                    staged += 1
                new_rows[str(tid)] = {'file': file, 'src': src_name(url)}
            if staged:
                sub, headers = ('t', ['--header-upload', 'Content-Type: image/webp']) if args.thumbs_only else ('h', [])
                p = rclone(['copy', str(stage), f'{args.dest}/{sub}', '--s3-no-check-bucket',
                            '--transfers', str(max(args.workers, 4)),
                            '--header-upload', 'Cache-Control: public, max-age=31536000, immutable', *headers])
                if p.returncode != 0:
                    print(f"ERROR: rclone copy に失敗 (rc={p.returncode})", file=sys.stderr)
                    return 1
                have |= ({os.path.splitext('h/' + f.name)[0] for f in stage.iterdir()} if args.thumbs_only
                         else {f"h/{f.name}" for f in stage.iterdir()})
                uploaded += staged
            manifest.update(new_rows)
            if new_rows or (removed and i == 0):
                write_manifest(manifest, args.dest, Path(tmp))
        print(f"[images] {min(i + BATCH, len(todo))}/{len(todo)} (新しい画像 {uploaded}、既にある画像 {reused}、"
              f"失敗 {len(failed)})", flush=True)

    print(f"[images] 完了: 新しい画像 {uploaded} 枚、既にある画像を使った {reused} 大会、失敗 {len(failed)} 件")
    for tid, url, r in failed[:20]:
        print(f"  失敗 {tid} {r} {url}" + (f" (URL が変わるまで {RETRY_DAYS} 日は試さない)" if permanent(r) else ""))
    with tempfile.TemporaryDirectory(prefix='spsp_img_') as tmp:
        save_failed(failed_memo, failed_prev, args.dest, Path(tmp))
    return finish(manifest, args)


def save_failed(failed_memo: dict, prev_text: str, dest: str, tmp: Path) -> None:
    text = failed_text(failed_memo)
    if text != prev_text and (failed_memo or prev_text.strip()):
        put_text(dest, FAILED, text, tmp, ['--header-upload', 'Cache-Control: no-store'], '取れなかった大会の記録')


def finish(manifest: dict, args) -> int:
    """縮小版と部門の表 (元画像を送り終えてから)。thumbs_only は縮小版をその場で作っているので作り足さない (元画像が無い)。"""
    if not args.thumbs_only:
        sync_thumbs(manifest, args.dest, args.thumb_limit)
    write_events(manifest, args.tournaments or args.index.with_name('tournaments.jsonl'), args.dest, args.thumbs_only)
    return 0


if __name__ == '__main__':
    sys.exit(main())
