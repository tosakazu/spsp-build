"""実績の最高順位・最高レベルが、ページの過去最高順位と同じ元 (学習中の追跡値・総合評価カスケードの現在値) から出るか。

2026-12-24 に見つかった 2 つの不具合:
  1. build_full が inject に peak_track を入れておらず、実績だけグリッドの点しか見ていなかった (実績が低く出る)
  2. 実績の「現在のレベル」に順位評価だけで決めた旧方式の値を渡していた (達していないレベルの実績が付く)

実行: OPENBLAS_NUM_THREADS=1 .venv/bin/python3 tests/meta/test_achievement_peak_source.py
"""
import datetime as dt
import os
import sys
import tempfile
from collections import defaultdict
from pathlib import Path

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
import spsp.cli.build_full as bf  # noqa: E402
from spsp.overlay import V4Overlay  # noqa: E402
from spsp.score import build_achievements  # noqa: E402

# 1. inject に追跡値が入る (run_build を差し替えて cfg だけ受け取る)
got = {}
orig = bf.run_build
bf.run_build = lambda cfg: got.update(cfg.v4_bt_inject)
try:
    track = {7: {'ensemble': (857, 1), 'tier_best': 80000}}
    inter = defaultdict(dict, peak_track=track, _all_tournaments=[], _t_meta_by_id={})
    inter['_bt_at_t'] = {}
    with tempfile.TemporaryDirectory() as d:
        bf.run_prod_build_with_v4_inject(inter, Path(d), dt.datetime(2026, 12, 24))
finally:
    bf.run_build = orig
assert got.get('peak_track') is track, 'inject に peak_track が無い'

# 2. 現在値はカスケードのレベルと表示順位 (どんぶり: 総合 1179 位 = Lv2。順位評価だけなら 881 位 = 旧 Lv3)
ov = V4Overlay.__new__(V4Overlay)
ov._cascade_latest = {'7': [2, 1552, 11.0]}
ov.player = lambda rec: rec
ov.player.rank_tables = {'ensemble_ranks': {0: {7: 1179}}}
assert ov.current_level_rank(7) == (2, 1179)
assert ov.current_level_rank(8) == (0, None)


def peaks(rank, lv, peak):
    z = {}
    a = build_achievements(7, rank, lv, [{'d': 30, 'ens': 1200, 'tjpr_lv': 2}], [], z, z, z, z, z, z, z,
                           peak_alltime_max_days=365, peak=peak)
    return {d['kind']: d['params'] for d in a if d['kind'].startswith('peak')}


lv, rank = ov.current_level_rank(7)
assert peaks(rank, lv, {'ensemble': (1168, 1), 'tier_best': 70000}) == {'peak_tier': {'lv': 2, 'tier': 'plus'}}
# 追跡値だけが 1000 位以内・Lv3 (グリッドの点には出ない) → 実績に出る
assert peaks(rank, lv, track[7]) == {'peak_rank': {'top': 1000}, 'peak_tier': {'lv': 3, 'tier': 'base'}}
print('ok: achievements use the tracked peak and the displayed level')
