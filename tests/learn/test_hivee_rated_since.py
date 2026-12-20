"""Hivee の大会を集計に入れ始める日時 (data_loader.HIVEE_RATED_SINCE) のテスト (plain assert)。

- None (既定、告知前) なら Hivee の本戦・下位クラスとも読まない。start.gg の大会は変わらない
- 日時を決めたら、それ以降に始まった大会だけ読む (JST)

実行: .venv/bin/python3 tests/learn/test_hivee_rated_since.py (リポジトリルートから)
"""
import json, os, sys, tempfile
from pathlib import Path
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..'))
from spsp import data_loader as D  # noqa: E402

TS = 1797000000   # 2026-12-11 23:40 JST
DERIVED = {"is_1on1": True, "is_offline": True, "class_bracket": {"phase_group_ids": []}}


def _event(d: Path, eid: int, source=None, class_from_hivee=False):
    d.mkdir(parents=True)
    attr = {"event_id": eid, "timestamp": TS, "offline": True, **({"source": source} if source else {})}
    (d / "attr.json").write_text(json.dumps(attr))
    (d / "standings.json").write_text(json.dumps({"data": [{"placement": i, "user_id": 100 + i} for i in range(1, 6)]}))
    (d / "derived.json").write_text(json.dumps(DERIVED))
    row = {"state": 3, "winner_id": 101, "loser_id": 102, "match_id": 1, "round": 1, "phase_bracket_type": "DOUBLE_ELIMINATION"}
    (d / "matches.json").write_text(json.dumps({"data": [row]}))
    if class_from_hivee:
        v = d / "class_phases" / "B_virtual"
        v.mkdir(parents=True)
        (v / "attr.json").write_text(json.dumps({"event_id": -(eid * 10 + 1), "timestamp": TS, "offline": True}))
        (v / "standings.json").write_text(json.dumps([{"placement": 1, "user_id": 104}, {"placement": 2, "user_id": 105}]))
        (v / "derived.json").write_text(json.dumps(DERIVED))
        (v / "matches.json").write_text("[]")
        (v / "hivee.json").write_text("{}")
        (v / "class_matches.json").write_text(json.dumps({"data": [{**row, "winner_id": 104, "loser_id": 105, "match_id": 2}],
                                                          "replaces_phase_group_ids": []}))


def _load(root):
    return {t.event_id: t for t in D.iter_tournaments(root, min_entrants=2)}


def main():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "events"
        _event(root / "2026/12/11/sgg/Singles", 1, class_from_hivee=True)
        _event(root / "2026/12/11/hv/Main", 100000001, source="hivee")
        orig = D.HIVEE_RATED_SINCE
        try:
            for since, want_hivee in ((None, False), ("2026-12-11T23:41", False), ("2026-12-11T23:00", True)):
                D.HIVEE_RATED_SINCE = since
                ts = _load(root)
                assert (100000001 in ts) is want_hivee, since
                assert (-11 in ts) is want_hivee, since                       # the Hivee class (virtual tournament)
                assert 1 in ts, since                                          # the start.gg event always
                pairs = {(m.winner_id, m.loser_id) for m in ts[1].matches}
                assert ((104, 105) in pairs) is want_hivee, since              # the Hivee class's sets in the start.gg event
                assert (101, 102) in pairs, since
        finally:
            D.HIVEE_RATED_SINCE = orig
    # the same check for the scripts that walk attr.json themselves (the tournament list, series)
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp) / "events"
        _event(root / "2026/12/11/sgg/Singles", 1, class_from_hivee=True)
        _event(root / "2026/12/11/hv/Main", 100000001, source="hivee")
        v = root / "2026/12/11/sgg/Singles/class_phases/B_virtual"
        a = json.loads((v / "attr.json").read_text()); a["timestamp"] = TS + 2; (v / "attr.json").write_text(json.dumps(a))
        orig = D.HIVEE_RATED_SINCE
        try:
            D.HIVEE_RATED_SINCE = None
            assert D.hivee_unrated_dir(v, a) and D.hivee_unrated_dir(root / "2026/12/11/hv/Main", {"source": "hivee", "timestamp": TS})
            assert not D.hivee_unrated_dir(root / "2026/12/11/sgg/Singles", {"timestamp": TS})
            # the class goes by its parent's start (TS), not its own (TS + 2)
            D.HIVEE_RATED_SINCE = "2026-12-11T23:40:01"
            assert D.hivee_unrated_dir(v, a)
            D.HIVEE_RATED_SINCE = "2026-12-11T23:40:00"
            assert not D.hivee_unrated_dir(v, a)
        finally:
            D.HIVEE_RATED_SINCE = orig
    print('test_hivee_rated_since: all assertions passed')


if __name__ == '__main__':
    main()
