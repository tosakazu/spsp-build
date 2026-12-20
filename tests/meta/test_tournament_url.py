"""tournament_url (大会ページの URL) のテスト.

実行: OPENBLAS_NUM_THREADS=1 .venv/bin/python3 tests/meta/test_tournament_url.py
(リポジトリルートから。unittest 等は使わず plain assert)
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
from spsp.meta import tournament_url  # noqa: E402

# start.gg の大会: attr.json の url は start.gg の中のパス
assert tournament_url('/tournament/victoire-1') == 'https://www.start.gg/tournament/victoire-1'
# start.gg 以外で開かれた大会 (Hivee): 絶対 URL をそのまま使う
assert tournament_url('https://hivee.jp/events/weekly-1') == 'https://hivee.jp/events/weekly-1'
# 無いとき
assert tournament_url('') is None
assert tournament_url(None) is None

print('test_tournament_url: all assertions passed')
