// deploy/live-worker/live.js の試験 (start.gg は偽物、書き出しはメモリ)。node --test tests/deploy/live_worker.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import {
  worstPlacement, isTargetEvent, inWindow, runLive, applyStandings, bracketLabels, placementBucket, BudgetExceeded, mergeSets, setRecord,
  ENDED_KEEP_SEC, STALE_SEC, STALE_RECHECK_SEC, REFRESH_MAX_AGE_SEC, STRUCT_KEEP_SEC,
} from "../../deploy/live-worker/live.js";

const NOW = 1_800_000_000;

function memStore() {
  const m = new Map();
  return {
    m,
    async get(k) { return m.has(k) ? JSON.parse(m.get(k)) : null; },
    async put(k, v) { m.set(k, JSON.stringify(v)); },
    async del(k) { m.delete(k); },
    async list(p) { return [...m.keys()].filter((k) => k.startsWith(p)); },
  };
}

// 偽の start.gg: tours = 一覧に出す大会、ev = 部門の中身 (phases / entrants / sets / standings)
function fakeGql(tours, ev, { budget = Infinity } = {}) {
  const calls = [];
  const gql = async (query, vars) => {
    if (calls.length >= budget) throw new BudgetExceeded();
    const name = query.match(/query (\w+)/)[1];
    calls.push([name, vars]);
    gql.count = calls.length;
    const page = (nodes) => ({ pageInfo: { total: nodes.length, totalPages: 1 }, nodes });
    switch (name) {
      case "LiveTournaments": return { data: { tournaments: page(tours) } };
      case "LivePhases": return { data: { event: { phases: ev.phases } } };
      case "LiveEntrants": return { data: { event: { entrants: page(ev.entrants) } } };
      case "LiveSets": return { data: { event: { sets: page(ev.sets.filter((s) => vars.after == null || s.updatedAt > vars.after)) } } };
      case "LiveStandings": return { data: { event: { standings: page(ev.standings) } } };
      // ブロックの構造 (2026-11-05): ev.struct[pg] があればそれ、無ければ速報のセットから (枠はシード)
      case "LiveStructSets": return { data: { phaseGroup: { sets: page((ev.struct?.[vars.pg]?.sets) || ev.sets.filter((x) => String(x.phaseGroup.id) === String(vars.pg)).map((x) => ({ id: x.id, round: x.round, identifier: x.identifier, wPlacement: 1, lPlacement: 2, winnerProgressionSeed: null, loserProgressionSeed: null, slots: x.slots.map((sl) => ({ prereqType: "seed", prereqId: "s" + sl.entrant.id, prereqPlacement: null })) }))) } } };
      case "LiveStructSeeds": return { data: { phaseGroup: { seeds: page((ev.struct?.[vars.pg]?.seeds) || ev.entrants.map((e) => ({ id: "s" + e.id, seedNum: e.initialSeedNum, groupSeedNum: e.initialSeedNum, entrant: { id: e.id }, progressionSource: null }))) } } };
      default: throw new Error(name);
    }
  };
  gql.calls = calls;
  gql.count = 0;
  return gql;
}

const entrant = (id, uid, seed, tag) => ({ id, name: tag, initialSeedNum: seed, participants: [{ gamerTag: tag, user: { id: uid } }] });
const set = (id, a, b, winner, updatedAt, pg = 10) => ({
  id, state: winner ? 3 : 2, round: 1, fullRoundText: "Winners Round 1", identifier: "A", winnerId: winner, totalGames: 3,
  startedAt: updatedAt - 60, completedAt: winner ? updatedAt : null, updatedAt, phaseGroup: { id: pg },
  slots: [{ entrant: { id: a }, standing: { stats: { score: { value: winner ? (winner === a ? 2 : 0) : null } } } },
          { entrant: { id: b }, standing: { stats: { score: { value: winner ? (winner === b ? 2 : 0) : null } } } }],
  games: [{ orderNum: 1, winnerId: winner, selections: [{ entrant: { id: a }, character: { id: 1302 } }] }],
});

function fixture({ state = "ACTIVE", updatedAt = NOW - 60 } = {}) {
  const tours = [{
    id: 1, name: "大会", slug: "tournament/x", url: "/tournament/x", startAt: NOW - 3600, endAt: NOW + 3600,
    images: [{ url: "https://images.start.gg/x.png" }],
    events: [
      { id: 100, name: "スマブラSP", slug: "tournament/x/event/sp", state, updatedAt, startAt: NOW - 3600, numEntrants: 4, isOnline: false, videogame: { id: 1386 } },
      { id: 101, name: "スト6", slug: "tournament/x/event/sf", state: "ACTIVE", updatedAt, startAt: NOW - 3600, numEntrants: 4, isOnline: false, videogame: { id: 43868 } },
    ],
  }];
  const ev = {
    phases: [{ id: 5, name: "Main", phaseOrder: 1, bracketType: "DOUBLE_ELIMINATION", state: "ACTIVE",
               phaseGroups: { nodes: [{ id: 10, displayIdentifier: "1", state: 2, bracketUrl: "https://www.start.gg/x/brackets/5/10" }] } }],
    entrants: [entrant(1, 11, 1, "A"), entrant(2, 22, 2, "B"), entrant(3, 33, 3, "C"), entrant(4, 44, 4, "D")],
    sets: [set(1000, 1, 4, 1, NOW - 600), set(1001, 2, 3, null, NOW - 120)],
    standings: [{ placement: 4, isFinal: false, entrant: { id: 4 } }],
  };
  return { tours, ev };
}

test("worstPlacement: 残り人数が入る区切り", () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 16, 17, 24, 25, 33].map(worstPlacement),
                   [1, 2, 3, 4, 5, 5, 7, 7, 9, 9, 13, 13, 17, 17, 25, 33]);
  assert.equal(worstPlacement(0), null);
});

test("isTargetEvent: スマブラ SP と下位クラスの名前", () => {
  assert.ok(isTargetEvent({ videogame: { id: 1386 }, name: "x" }));
  assert.ok(isTargetEvent({ videogame: { id: 1 }, name: "Bクラス" }));
  assert.ok(isTargetEvent({ videogame: { id: 1 }, name: "C-class" }));
  assert.ok(!isTargetEvent({ videogame: { id: 1 }, name: "Ultimate Singles" }));
});

test("inWindow: 開始予定の 6 時間前から、終わりから 12 時間以内", () => {
  assert.ok(inWindow({ startAt: NOW - 10, endAt: NOW + 10 }, NOW));
  assert.ok(inWindow({ startAt: NOW + 600, endAt: NOW + 3600 }, NOW));   // 予定より早く始めた大会 (渋谷達 #149、19:00 予定を 18:50 に自動開始)
  assert.ok(!inWindow({ startAt: NOW + 7 * 3600, endAt: NOW + 9 * 3600 }, NOW));
  assert.ok(!inWindow({ startAt: NOW - 20 * 3600, endAt: NOW - 13 * 3600 }, NOW));
});

test("applyStandings: 確定は placement、残りは place_min、プールは最後のセットの", () => {
  const doc = {
    phases: [{ order: 1, type: "DOUBLE_ELIMINATION", groups: [{ id: 10 }] }, { order: 2, type: "DOUBLE_ELIMINATION", groups: [{ id: 20 }] }],
    entrants: { 1: {}, 2: {}, 3: {} },
    sets: [{ pg: 10, e: [1, 2] }, { pg: 20, e: [1, 3] }],
  };
  applyStandings(doc, { 2: [3, true] });
  assert.deepEqual([doc.entrants[1].pg, doc.entrants[2].pg, doc.entrants[3].pg], [20, 10, 20]);
  assert.equal(doc.entrants[2].placement, 3);
  assert.equal(doc.entrants[2].place_min, null);
  assert.equal(doc.entrants[1].place_min, 2);   // 残り 2 人
});

test("runLive: ACTIVE のスマブラ部門だけ書き、index に選手の uid を載せる", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  const gql = fakeGql(tours, ev);
  const r = await runLive({ gql, store, now: NOW });
  assert.equal(r.events, 1);
  const index = await store.get("index.json");
  assert.deepEqual(index.events.map((e) => e.event_id), [100]);
  assert.equal(index.events[0].image, "https://images.start.gg/x.png");
  assert.deepEqual(index.players["11"], [100]);
  const doc = await store.get("events/100.json");
  assert.equal(doc.entrants["1"].seed, 1);
  assert.equal(doc.entrants["4"].final, false);
  assert.equal(doc.entrants["1"].place_min, 4);   // 残り 4 人 (isFinal の人がいない)
  assert.equal(doc.sets.length, 2);
  assert.equal(doc.tournament_url, "https://www.start.gg/tournament/x");
  // 開始したブロックの構造を 1 回だけ取る
  assert.deepEqual(gql.calls.map((c) => c[0]), ["LiveTournaments", "LivePhases", "LiveEntrants", "LiveSets", "LiveStandings", "LiveStructSets", "LiveStructSeeds"]);
  const lv = gql.calls[0][1];   // beforeDate は終了予定で効くので、開催中 (終了がまだ先) の大会が落ちないよう先まで取る
  assert.ok(lv.before > NOW && lv.after < NOW, JSON.stringify(lv));
});

test("runLive: updatedAt が同じで取り直して間もない部門は一覧だけ", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const gql = fakeGql(tours, ev);
  await runLive({ gql, store, now: NOW + 30 });
  assert.deepEqual(gql.calls.map((c) => c[0]), ["LiveTournaments"]);
  // REFRESH_MAX_AGE_SEC を過ぎたら取り直す (参加者は人数が同じなので取らない)。セットは続きから
  const gql2 = fakeGql(tours, ev);
  await runLive({ gql: gql2, store, now: NOW + REFRESH_MAX_AGE_SEC + 1 });
  assert.deepEqual(gql2.calls.map((c) => c[0]), ["LiveTournaments", "LivePhases", "LiveSets", "LiveStandings"]);
  assert.ok(gql2.calls[2][1].after > 0);
  assert.equal((await store.get("events/100.json")).sets.length, 2);   // 前回のセットは残る
});

test("runLive: ACTIVE でなくなったら最後に取り直して ended、ENDED_KEEP_SEC 後に消す", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const done = fixture({ state: "COMPLETED", updatedAt: NOW + 100 });
  done.ev.standings = [1, 2, 3, 4].map((id) => ({ placement: id, isFinal: true, entrant: { id } }));
  await runLive({ gql: fakeGql(done.tours, done.ev), store, now: NOW + 120 });
  let index = await store.get("index.json");
  assert.equal(index.events[0].ended, true);
  assert.equal((await store.get("events/100.json")).entrants["2"].placement, 2);
  const gql = fakeGql(done.tours, done.ev);
  await runLive({ gql, store, now: NOW + 600 });
  assert.deepEqual(gql.calls.map((c) => c[0]), ["LiveTournaments"]);   // 終わった後は取り直さない
  await runLive({ gql: fakeGql(done.tours, done.ev), store, now: NOW + 120 + ENDED_KEEP_SEC });
  index = await store.get("index.json");
  assert.equal(index.events.length, 0);
  assert.equal(await store.get("events/100.json"), null);
});

test("runLive: 終わった部門が ACTIVE に戻ったら (ブラケットの開始し直しなど) ended を外す", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const off = fixture({ state: "CREATED", updatedAt: NOW + 100 });
  await runLive({ gql: fakeGql(off.tours, off.ev), store, now: NOW + 120 });
  assert.equal((await store.get("index.json")).events[0].ended, true);
  // updatedAt が変わって戻った
  const back = fixture({ state: "ACTIVE", updatedAt: NOW + 200 });
  await runLive({ gql: fakeGql(back.tours, back.ev), store, now: NOW + 240 });
  assert.equal((await store.get("index.json")).events[0].ended, false);
  assert.equal((await store.get("events/100.json")).ended_at, undefined);
  assert.equal((await store.get("_state.json")).events["100"].ended_at, undefined);
  // その後ふつうに終わる
  const done = fixture({ state: "COMPLETED", updatedAt: NOW + 300 });
  await runLive({ gql: fakeGql(done.tours, done.ev), store, now: NOW + 360 });
  assert.equal((await store.get("index.json")).events[0].ended, true);
});

test("runLive: 終わった部門が updatedAt の変わらないまま ACTIVE に戻っても ended を外す", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const off = fixture({ state: "CREATED" });
  await runLive({ gql: fakeGql(off.tours, off.ev), store, now: NOW + 120 });
  assert.equal((await store.get("index.json")).events[0].ended, true);
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW + 240 });
  assert.equal((await store.get("index.json")).events[0].ended, false);
  assert.equal((await store.get("events/100.json")).ended_at, undefined);
});

test("runLive: 動きの無い ACTIVE (閉じ忘れ) は載せない・STALE_RECHECK_SEC の間は取り直さない", async () => {
  const { tours, ev } = fixture({ updatedAt: NOW - STALE_SEC - 10 });
  for (const s of ev.sets) s.updatedAt = NOW - STALE_SEC - 10;
  const store = memStore();
  const r = await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  assert.equal(r.events, 0);
  const gql = fakeGql(tours, ev);
  await runLive({ gql, store, now: NOW + 60 });
  assert.deepEqual(gql.calls.map((c) => c[0]), ["LiveTournaments"]);
  const gql2 = fakeGql(tours, ev);
  await runLive({ gql: gql2, store, now: NOW + STALE_RECHECK_SEC + 1 });
  assert.equal(gql2.calls.length > 1, true);   // 見直す
});

test("runLive: 部門の updatedAt が古くても、セットが動いていれば載せる (2 日目の大会など)", async () => {
  const { tours, ev } = fixture({ updatedAt: NOW - STALE_SEC - 10 });
  const r = await runLive({ gql: fakeGql(tours, ev), store: memStore(), now: NOW });
  assert.equal(r.events, 1);
});

test("runLive: 問い合わせの上限に当たったら残りは次の回 (前回の分は残す)", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  const r = await runLive({ gql: fakeGql(tours, ev, { budget: 3 }), store, now: NOW });
  assert.equal(r.deferred, 1);
  assert.equal(r.events, 0);
  const r2 = await runLive({ gql: fakeGql(tours, ev), store, now: NOW + 60 });
  assert.equal(r2.events, 1);
});

test("applyStandings: 下位クラスのフェーズにいる人は残り人数に数えない・プールは時刻で決める", () => {
  const doc = {
    phases: [{ order: 1, type: "DOUBLE_ELIMINATION", groups: [{ id: 10 }] },
             { order: 2, type: "SINGLE_ELIMINATION", cls: true, groups: [{ id: 30 }] },
             { order: 0, type: "DOUBLE_ELIMINATION", groups: [{ id: 20 }] }],   // 後のフェーズが order 0 (作った順)
    entrants: { 1: {}, 2: {}, 3: {}, 4: {} },
    sets: [{ pg: 10, e: [1, 2], winner: 1, completed_at: 100 }, { pg: 10, e: [3, 4], winner: 3, completed_at: 110 },
           { pg: 20, e: [1, 3], winner: null, started_at: 200 }, { pg: 30, e: [2, 4], winner: 2, completed_at: 210 },
           { pg: 30, e: [2, null], winner: null }],
  };
  applyStandings(doc, {});
  assert.deepEqual([1, 2, 3, 4].map((i) => doc.entrants[i].pg), [20, 30, 20, 30]);
  assert.deepEqual([1, 2, 3, 4].map((i) => doc.entrants[i].in_class), [false, true, false, true]);
  assert.equal(doc.entrants[1].place_min, 2);
  assert.equal(doc.entrants[2].place_min, null);
});

test("bracketLabels: ビルドと同じブラケットの位置 (フェーズをつなぐ・敗者側は順位・下位クラスは独立)", () => {
  const set = (id, pg, round, e, winner) => ({ id, pg, round, e, winner, bye: false });
  const doc = {
    phases: [
      { id: 1, name: "Pool", order: 1, type: "DOUBLE_ELIMINATION", seeds: 16, groups: [{ id: 11 }, { id: 12 }] },
      { id: 2, name: "TOP8", order: 2, type: "DOUBLE_ELIMINATION", seeds: 8, groups: [{ id: 21 }] },
      { id: 3, name: "Bクラス", order: 3, type: "SINGLE_ELIMINATION", seeds: 8, groups: [{ id: 31 }] },
      { id: 4, name: "予選", order: 0, type: "ROUND_ROBIN", seeds: 16, groups: [{ id: 41 }] },
    ],
    entrants: { 1: { placement: 7 }, 2: {}, 3: {}, 4: {} },
    sets: [
      ...[11, 11, 11, 11, 12, 12, 12, 12].map((pg, i) => set(100 + i, pg, 1, [3, 4], 3)),
      ...[11, 11, 12, 12].map((pg, i) => set(200 + i, pg, 2, [3, 4], null)),
      { ...set(299, 12, 1, [3, null], null), bye: true },   // bye は数えない
      ...[0, 1].map((i) => set(300 + i, 21, 1, [3, 4], null)),   // TOP8 の勝者側は 4 人 (2 試合)。2 つ目以降のフェーズの TOP N はそのフェーズの大きさから
      set(400, 21, -1, [2, 1], 2),        // 負けた人は 7 位 → Losers TOP 8
      set(401, 21, -1, [3, 4], null),     // 同じラウンドの終わったセットに合わせる
      set(402, 21, -2, [3, 4], null),     // 無ければラウンドから (start.gg は敗者側決勝ほど |round| が大きい。ここでは -2 = 敗者側決勝 = 3)
      ...[0, 1, 2, 3].map((i) => set(500 + i, 31, 1, [3, 4], null)),
      ...[0, 1].map((i) => set(510 + i, 31, 2, [3, 4], null)),
      set(600, 41, 1, [3, 4], 3),
    ],
  };
  bracketLabels(doc);
  const at = (id) => doc.sets.find((s) => s.id === id).label;
  assert.equal(at(100), "Winners TOP 16");
  assert.equal(at(200), "Winners TOP 8");
  assert.equal(at(300), "Winners TOP 4");
  assert.equal(at(400), "Losers TOP 8");
  assert.equal(at(401), "Losers TOP 8");
  assert.equal(at(402), "Losers TOP 3");
  assert.equal(at(500), "B-Winners TOP 8");
  assert.equal(at(510), "B-Winners TOP 4");
  assert.equal(at(600), "総当たり");
  assert.deepEqual([1, 2, 3, 4, 5, 7, 9, 13, 25, 49, 289].map(placementBucket), [1, 2, 3, 4, 6, 8, 12, 16, 32, 64, 384]);
});

test("bracketLabels: 本戦のフェーズは人数の多い順につなぐ (phaseOrder が TOP8 → TOP96 でも)", () => {
  const sets = (pg, counts) => Object.entries(counts).flatMap(([r, n]) =>
    Array.from({ length: n }, (_, i) => ({ id: `${pg}-${r}-${i}`, pg, round: Number(r), e: [1, 2], winner: null, bye: false })));
  const doc = {
    phases: [
      { id: 1, name: "Bracket", order: 1, type: "DOUBLE_ELIMINATION", seeds: 256, groups: [{ id: 11 }] },
      { id: 2, name: "TOP8", order: 2, type: "DOUBLE_ELIMINATION", seeds: 8, groups: [{ id: 21 }] },
      { id: 3, name: "TOP96", order: 3, type: "DOUBLE_ELIMINATION", seeds: 96, groups: [{ id: 31 }] },
    ],
    entrants: {},
    sets: [...sets(11, { 1: 128, 2: 64, 3: 32 }), ...sets(21, { 1: 2, 2: 1, 3: 1 }), ...sets(31, { 1: 16, 2: 8, 3: 4 })],
  };
  bracketLabels(doc);
  const at = (id) => doc.sets.find((s) => s.id === id).label;
  assert.equal(at("31-1-0"), "Winners TOP 32");
  assert.equal(at("21-1-0"), "Winners TOP 4");
});

test("bracketLabels: 敗者側のまだ終わっていないラウンドは敗者側決勝から数える (19 人: -4 = 敗者側 1 回戦 … -10 = 敗者側決勝)", () => {
  const doc = {
    phases: [{ id: 1, name: "Singles", order: 1, type: "DOUBLE_ELIMINATION", seeds: 19, groups: [{ id: 11 }] }],
    entrants: {},
    sets: [-4, -5, -6, -7, -8, -9, -10].map((r) => ({ id: r, pg: 11, round: r, e: [1, 2], winner: null, bye: false })),
  };
  bracketLabels(doc);
  assert.deepEqual(doc.sets.map((s) => s.label), [24, 16, 12, 8, 6, 4, 3].map((n) => `Losers TOP ${n}`));
});

test("bracketLabels: プールの敗者側決勝は次のフェーズに進む人数の次の順位", () => {
  const doc = {
    phases: [
      { id: 1, name: "Pools", order: 1, type: "DOUBLE_ELIMINATION", seeds: 64, groups: [{ id: 11 }] },
      { id: 2, name: "TOP8", order: 2, type: "DOUBLE_ELIMINATION", seeds: 8, groups: [{ id: 21 }] },
    ],
    entrants: {},
    sets: [
      ...[1, 2, 3].map((r) => ({ id: `w${r}`, pg: 11, round: r, e: [1, 2], winner: null, bye: false })),
      { id: "w21", pg: 21, round: 1, e: [1, 2], winner: null, bye: false },
      ...[-1, -2, -3].map((r) => ({ id: r, pg: 11, round: r, e: [1, 2], winner: null, bye: false })),
    ],
  };
  bracketLabels(doc);
  const at = (id) => doc.sets.find((s) => s.id === id).label;
  assert.equal(at(-3), "Losers TOP 12");   // 8 人が進む → 敗者側決勝で負けた人は 9〜12 位
  assert.equal(at(-2), "Losers TOP 16");
});

test("mergeSets: プールが始まって本物の id になったら、同じプール・識別子の仮の id (preview_…) のセットを捨てる", () => {
  const rec = (id, pg, ident, winner = null) => ({ id, pg, round: 2, ident, e: [1, winner ? 2 : null], winner });
  const prev = [rec("preview_10_2_0", 10, "D"), rec("preview_10_2_1", 10, "E"), rec("preview_20_2_0", 20, "D")];
  const out = mergeSets(prev, [rec(5001, 10, "D", 1)]);
  assert.deepEqual(out.map((s) => String(s.id)), ["5001", "preview_10_2_1", "preview_20_2_0"]);   // 別の識別子・別のプールの仮のセットは残す
  assert.deepEqual(mergeSets(null, [rec("preview_10_2_0", 10, "D")]).map((s) => s.id), ["preview_10_2_0"]);
});

test("runLive: 前回の仮の id のセットは、本物のセットが来たら消える (進んだ後に「次 未定」が残らない)", async () => {
  const { tours, ev } = fixture();
  ev.sets = [{ ...set("preview_10_1_0", 1, 4, null, NOW - 600), state: 1, slots: [{ entrant: { id: 1 } }, { entrant: null }] }, { ...set(1001, 2, 3, null, NOW - 120), identifier: "B" }];
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  assert.deepEqual((await store.get("events/100.json")).sets.map((s) => String(s.id)), ["1001", "preview_10_1_0"]);
  const later = NOW + 600;
  tours[0].events[0].updatedAt = later - 10;
  ev.sets = [set(1000, 1, 4, 1, later - 30), { ...set(1001, 2, 3, null, NOW - 120), identifier: "B" }];   // 仮の id は差分に出てこない
  await runLive({ gql: fakeGql(tours, ev), store, now: later });
  assert.deepEqual((await store.get("events/100.json")).sets.map((s) => String(s.id)), ["1000", "1001"]);
});

test("setRecord: 枠の前の試合 (pre) は prereqType が set のときだけ [ID, 1 勝者 / 2 敗者]", () => {
  const r = setRecord({ id: 5, slots: [
    { prereqType: "set", prereqId: 109714019, prereqPlacement: 2, entrant: { id: 1 } },
    { prereqType: "seed", prereqId: 777, prereqPlacement: 3, entrant: null },
  ] });
  assert.deepEqual(r.pre, [["109714019", 2], null]);
  assert.deepEqual(setRecord({ id: 6, slots: [] }).pre, []);
});

test("構造: 開始したブロックは 1 回だけ取り、作り直し (知らない試合 ID) と終わったときだけ取り直す・古いものは消す", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const st = await store.get("struct/10.json");
  assert.equal(st.pg, "10");
  assert.equal(st.type, "DOUBLE_ELIMINATION");
  assert.deepEqual(st.sets.map((x) => x[0]).sort(), ["1000", "1001"]);
  assert.deepEqual(st.sets[0][7][0], ["seed", "s1", null]);
  assert.equal(st.seeds.length, 4);
  assert.deepEqual(Object.keys((await store.get("struct/e100.json")).groups), ["10"]);
  // 取り直しの回: 試合が同じなら構造は取らない
  const g2 = fakeGql(tours, ev);
  await runLive({ gql: g2, store, now: NOW + REFRESH_MAX_AGE_SEC + 1 });
  assert.ok(!g2.calls.some((c) => /Struct/.test(c[0])));
  // ブラケットの作り直し: 知らない試合 ID が出たら取り直す
  ev.sets.push(set(2000, 1, 2, null, NOW + 400));
  const g3 = fakeGql(tours, ev);
  await runLive({ gql: g3, store, now: NOW + 2 * REFRESH_MAX_AGE_SEC + 2 });
  assert.ok(g3.calls.some((c) => c[0] === "LiveStructSets"));
  assert.ok((await store.get("struct/10.json")).sets.some((x) => x[0] === "2000"));
  // ブロックが終わったら 1 回だけ取り直す (通過先を確かめる)
  ev.phases[0].phaseGroups.nodes[0].state = 3;
  ev.sets.forEach((x) => { x.updatedAt = NOW + 900; });
  const g4 = fakeGql(tours, ev);
  await runLive({ gql: g4, store, now: NOW + 3 * REFRESH_MAX_AGE_SEC + 3 });
  assert.ok(g4.calls.some((c) => c[0] === "LiveStructSets"));
  const g5 = fakeGql(tours, ev);
  await runLive({ gql: g5, store, now: NOW + 4 * REFRESH_MAX_AGE_SEC + 4 });
  assert.ok(!g5.calls.some((c) => /Struct/.test(c[0])));
  // STRUCT_KEEP_SEC を過ぎたら消す (部門の速報が消えたあとも、それまでは残す)
  await runLive({ gql: fakeGql([], ev), store, now: NOW + STRUCT_KEEP_SEC + 10000 });
  assert.equal(await store.get("struct/10.json"), null);
  assert.equal(await store.get("struct/e100.json"), null);
});

test("構造: 仮の id (開始前) のブロックは取らない", async () => {
  const { tours, ev } = fixture();
  ev.sets = ev.sets.map((x) => ({ ...x, id: "preview_10_1_" + x.id }));
  const store = memStore();
  const g = fakeGql(tours, ev);
  await runLive({ gql: g, store, now: NOW });
  assert.ok(!g.calls.some((c) => /Struct/.test(c[0])));
  assert.equal(await store.get("struct/10.json"), null);
});

test("最初の取得が 1 回の上限に収まらない部門は、途中経過を pending/ に置いて次の回に続きから読む", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  // 1 回目: 一覧・フェーズ・参加者まで (セットの前で上限)
  const g1 = fakeGql(tours, ev, { budget: 3 });
  const r1 = await runLive({ gql: g1, store, now: NOW });
  assert.equal(r1.deferred, 1);
  assert.equal(r1.events, 0);
  assert.ok(store.m.has("pending/100.json"), "途中経過を置く");
  assert.equal((await store.get("index.json")).events.length, 0);
  // 2 回目: 参加者は読み直さず、セットと順位を読んで載せる。途中経過は消す
  const g2 = fakeGql(tours, ev);
  const r2 = await runLive({ gql: g2, store, now: NOW + 300 });
  assert.equal(r2.events, 1);
  assert.ok(!g2.calls.some(([n]) => n === "LiveEntrants"), "参加者は続きから (読み直さない)");
  assert.ok(g2.calls.some(([n, v]) => n === "LiveSets" && v.after == null));
  assert.ok(!store.m.has("pending/100.json"));
  const doc = await store.get("events/100.json");
  assert.equal(doc._init, undefined);
  assert.equal(doc._sets_after, NOW, "次の回は読み始めの時刻より後のセットを読み直す");
  assert.equal(Object.keys(doc.entrants).length, ev.entrants.length);
  assert.equal(doc.sets.length, ev.sets.length);
});

test("上限で手を付けられなかった部門には途中経過を置かない・ACTIVE でなくなった部門の途中経過は消す", async () => {
  const { tours, ev } = fixture();
  const store = memStore();
  const r0 = await runLive({ gql: fakeGql(tours, ev, { budget: 1 }), store, now: NOW });   // 一覧だけで上限
  assert.equal(r0.deferred, 1);
  assert.ok(!store.m.has("pending/100.json"));
  await runLive({ gql: fakeGql(tours, ev, { budget: 3 }), store, now: NOW });
  assert.ok(store.m.has("pending/100.json"));
  tours[0].events[0].state = "COMPLETED";
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW + 300 });
  assert.ok(!store.m.has("pending/100.json"));
});

test("選手ごとの小さいファイル: その人の試合・相手・未定の枠の前の試合だけ。小さい部門は分けない", async () => {
  const { buildSlices, sliceCount, SLICE_MIN_ENTRANTS } = await import("../../deploy/live-worker/live.js");
  const entrants = {};
  for (let i = 1; i <= SLICE_MIN_ENTRANTS; i++) entrants[i] = { name: "p" + i, tag: "p" + i, uid: 1000 + i, seed: i };
  const mk = (id, a, b, winner, pre = [null, null]) => ({ id, pg: 10, round: 1, ident: "A", e: [a, b], score: [null, null], winner, pre });
  const sets = [mk(1, 1, 2, 1), mk(2, 3, 4, null), mk(3, 5, 6, null), mk(4, 1, null, null, [null, ["2", 1]]), mk(5, 7, 8, 7)];
  const doc = { v: 3, event_id: 9, event_name: "E", phases: [{ id: 1, groups: [{ id: 10 }] }], entrants, sets, _sets_after: 5, updated_at: 7 };
  const n = sliceCount(doc);
  assert.equal(n, Math.ceil(SLICE_MIN_ENTRANTS / 48));
  assert.equal(sliceCount({ entrants: { 1: { uid: 1 } } }), 0);
  const slices = buildSlices(doc, n);
  assert.equal(slices.length, n);
  const sl = slices[1001 % n];   // p1 の分
  assert.deepEqual(sl.slice, [n, 1001 % n]);
  assert.equal(sl._sets_after, undefined);
  assert.deepEqual(sl.phases, doc.phases);
  const ids = sl.sets.map((x) => x.id);
  assert.ok(ids.includes(1) && ids.includes(4), "自分の試合");
  assert.ok(ids.includes(2), "相手が未定の枠の前の試合");
  for (const id of [1, 2, 3, 4]) assert.ok(sl.entrants[id], "試合に出てくる参加者 " + id);
  // どの人も自分の組に自分と自分の試合が入っている
  for (const [id, e] of Object.entries(entrants)) {
    const s2 = slices[e.uid % n];
    assert.ok(s2.entrants[id]);
    for (const st of sets) if (st.e.map(String).includes(id)) assert.ok(s2.sets.some((x) => x.id === st.id));
  }
});

test("選手ごとの小さいファイルを書き、一覧に数を載せる。消えた部門の分は消す", async () => {
  const { SLICE_MIN_ENTRANTS } = await import("../../deploy/live-worker/live.js");
  const { tours, ev } = fixture();
  for (let i = 0; i < SLICE_MIN_ENTRANTS; i++) ev.entrants.push(entrant(1000 + i, 5000 + i, 10 + i, "x" + i));
  tours[0].events[0].numEntrants = ev.entrants.length;
  const store = memStore();
  await runLive({ gql: fakeGql(tours, ev), store, now: NOW });
  const n = (await store.get("index.json")).events[0].slices;
  assert.ok(n >= 2);
  assert.equal([...store.m.keys()].filter((k) => k.startsWith("slices/100/")).length, n);
  const sl = await store.get(`slices/100/${n}-0.json`);
  assert.deepEqual(sl.slice, [n, 0]);
  assert.ok(Object.keys(sl.entrants).length < ev.entrants.length);
  // 部門が窓から外れたら消える
  await runLive({ gql: fakeGql([], ev), store, now: NOW + 86400 });
  assert.equal([...store.m.keys()].filter((k) => k.startsWith("slices/")).length, 0);
});
