"""統合したアカウントで出た大会のシード (2026-12-29)。

不具合: 順位と試合は apply_user_merges で統合先の uid になるが、load_event_seeds は seeds.json を統合前の uid のまま
返していたので、旧アカウントで出た大会の SPR・UF が空欄になっていた。

実行: OPENBLAS_NUM_THREADS=1 .venv/bin/python3 tests/meta/test_seed_user_merges.py
"""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
from spsp import derived, meta  # noqa: E402
from spsp.common import placement_to_w2w  # noqa: E402
from spsp.data_loader import Match, Tournament, apply_user_merges  # noqa: E402

MERGES = {101: 102, 102: 5, 201: 6}   # 101 → 102 → 5 は連鎖
derived.load_user_merges = lambda: dict(MERGES)
meta._merged_uids.cache_clear()


def event(tmp, seeds):
    d = tempfile.mkdtemp(dir=tmp)
    with open(os.path.join(d, 'seeds.json'), 'w') as f:
        json.dump({'data': [{'user_id': u, 'seed_num': s} for u, s in seeds]}, f)
    return d


with tempfile.TemporaryDirectory() as tmp:
    # 連鎖の先 (101 → 102 → 5) にシードが付く。統合していない人はそのまま
    seeds = [(1, 1), (2, 2), (3, 3), (4, 4), (101, 5)]
    d = event(tmp, seeds)
    assert meta.load_event_seeds(d) == {1: 1, 2: 2, 3: 3, 4: 4, 5: 5}

    # シード 5 の旧 uid 101 が 1 位 → uid 5 の SPR が出る
    t = Tournament(timestamp=1, event_path=d, standings=[(1, 101), (2, 1), (3, 2), (4, 3), (5, 4)],
                   matches=[Match(timestamp=1, winner_id=101, loser_id=u, event_path=d) for u in (1, 2, 3, 4)])
    apply_user_merges([t], MERGES)
    pl, si = meta.build_placements_seeds([t])
    assert pl[id(t)][5] == 1
    assert si[id(t)][5]['seed'] == 5
    assert si[id(t)][5]['spr'] == placement_to_w2w(5) - placement_to_w2w(1) == 4, si[id(t)][5]

    # 旧 201 と新 6 の両方が居たら 6 本人のシード (並び順によらない)
    for order in ([(201, 1), (6, 2)], [(6, 2), (201, 1)]):
        assert meta.load_event_seeds(event(tmp, order)) == {6: 2}

print('ok')
