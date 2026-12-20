"""大会アイコンの取得 (deploy/sync_tournament_images.py) で、Hivee の大会のアイコンを安全に扱うことのテスト (plain assert)。

- Hivee の大会 (ID 1 億以上) は、画像として読めたものだけを WebP に描き直して置く。SVG・HTML などは置かない
- リダイレクトを追わない。大きすぎるファイルは途中でやめる (start.gg の大会も同じ上限)

実行: .venv/bin/python3 tests/meta/test_tournament_image_hivee.py (リポジトリルートから)
"""
import io, os, sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', 'deploy'))
import sync_tournament_images as S  # noqa: E402
from PIL import Image  # noqa: E402


def _png(w=800, h=600):
    out = io.BytesIO()
    Image.new('RGB', (w, h), (200, 30, 30)).save(out, 'PNG')
    return out.getvalue()


class _Resp:
    def __init__(self, status=200, body=b'', headers=None, redirect=False):
        self.status_code, self._body, self.headers, self.is_redirect = status, body, headers or {}, redirect

    def __enter__(self):
        return self

    def __exit__(self, *a):
        return False

    def iter_content(self, n):
        for i in range(0, len(self._body), n):
            yield self._body[i:i + n]


class _Session:
    def __init__(self, resp):
        self.resp, self.calls = resp, []

    def get(self, url, **kw):
        self.calls.append(kw)
        return self.resp


def main():
    assert S.is_hivee(100000001) and not S.is_hivee(99999999)
    # Hivee: drawn again as a WebP of at most HIVEE_PX
    body, _, reason = S.fetch_one(_Session(_Resp(body=_png())), 'https://hivee.jp/a.png', False, hivee=True)
    assert reason is None
    with Image.open(io.BytesIO(body)) as im:
        assert im.format == 'WEBP' and max(im.size) == S.HIVEE_PX
    # not an image (an SVG with a script): nothing is placed
    svg = b'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
    body, _, reason = S.fetch_one(_Session(_Resp(body=svg)), 'https://hivee.jp/a.svg', False, hivee=True)
    assert body is None and reason.startswith('画像として読めない') and S.permanent(reason)
    # Hivee: redirects are not followed
    sess = _Session(_Resp(status=302, redirect=True))
    body, _, reason = S.fetch_one(sess, 'https://hivee.jp/a.png', False, hivee=True)
    assert body is None and reason == 'リダイレクト' and sess.calls[0]['allow_redirects'] is False
    # start.gg: kept as it is, redirects followed
    sess = _Session(_Resp(body=b'raw-bytes'))
    body, _, reason = S.fetch_one(sess, 'https://images.start.gg/a.png', False)
    assert body == b'raw-bytes' and sess.calls[0]['allow_redirects'] is True
    # too big (by header, and by the bytes read)
    assert S.download(_Session(_Resp(body=b'x', headers={'Content-Length': str(S.MAX_BYTES + 1)})), 'u')[1] == '大きすぎる'
    assert S.download(_Session(_Resp(body=b'x' * (S.MAX_BYTES + 1))), 'u')[1] == '大きすぎる'
    print('test_tournament_image_hivee: all assertions passed')


if __name__ == '__main__':
    main()
