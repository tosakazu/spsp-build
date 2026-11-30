// live.js — 開催中の大会の速報 (プレイヤーページの「参加中の大会」) を start.gg から取って書き出す。副作用は引数の gql / store だけ。
//
// ランキング用の取得 (smash_database の download.py) とは別物。ここで書くものはランキングに入らない。
// 2026-10-28 から 5 分ごと (wrangler.toml の cron)。ログインした人のブラウザは start.gg から直接読み直す (spsp-web js/live_fetch.js が
// このファイルの順位・ブラケットの位置の計算を写している。applyStandings / bracketLabels などを変えるときは両方)。
// 載せるのは start.gg が ACTIVE と言っている部門だけ。ACTIVE でなくなったら最後に 1 回取り直して ENDED_KEEP_SEC だけ残し、
// その後は消す (確定した結果は通常の取得とビルドが拾う)。ランキングの対象外になる大会 (オンライン・身内など) も載せる
// (スマブラ SP の部門、または下位クラスの名前の部門。download.py の _LOWER_CLASS_NAME_PAT と同じ)。
//
// 書き出し (store のキー。R2 では live/<地域>/ の下):
//   index.json             {"v","updated_at","events":[概要…],"players":{"<start.gg user id>":[event_id…]}}
//   events/<event_id>.json 部門: フェーズ・プール (start.gg のブラケット URL)、参加者 (シード・順位)、セット (ラウンド・スコア・キャラ)
//   _state.json            次の回が使うもの (部門ごとの start.gg の updatedAt・取り直した時刻・セットの続き・構造を取ったブロック)
//   struct/<pg>.json       ブロック (phaseGroup) の構造 (2026-11-05)。開始したブロックごとに 1 回だけ取る (結果報告が start.gg の障害中に
//                          次の試合を計算する: spsp-web worker/src/api/bracket_engine.ts)。試合のつながり (不戦勝の試合も)・勝ったとき / 負けたときの順位・
//                          次のフェーズのどのシードに入るか (winnerProgressionSeed / loserProgressionSeed)・シード (前のフェーズのどこから来るか)。
//                          取り直すのは、ブラケットが作り直された (知らない試合 ID が出た) ときと、ブロックが終わったとき (通過先を確かめる) だけ
//   struct/e<event_id>.json 部門のブロック → 構造を取った時刻 (読む側はこれを見て変わったブロックだけ読む)
//
// 1 回あたりの問い合わせ: 大会一覧 (部門の state / updatedAt 込み) を数ページ。中身を取り直すのは、updatedAt が動いた部門と、
// REFRESH_MAX_AGE_SEC 以上取り直していない部門だけ (updatedAt が試合の報告で動かない場合の保険)。取り直しは
// フェーズ・プール 1 回 + 前回以降に更新されたセット (updatedAfter) + 順位 + 参加者 (初回と人数が変わったときだけ)。
// 1 回に送るのは MAX_REQUESTS_PER_RUN まで (start.gg は 1 分 80 回まで。残りは次の回)。
//
// 順位: entrants[].placement / final は start.gg の standings (final = isFinal)。まだ残っている参加者には、トーナメント
// (ELIMINATION) なら place_min = 残り人数から決まる「最悪でもこの順位」(1,2,3,4,5,7,9,13,17,25,… の区切り) を付ける。
// 例: 残り 12 人なら 9 (= 9 位以上)。
//
// セットの label はビルドの試合と同じ「ブラケットの位置」(Winners TOP 64 / Losers TOP 12 / Grand Final / B-Winners TOP 8 / 総当たり …)。
// 計算は smash_database の redownload_matches_v2.compute_global_top_x と同じ (bracketLabels)。

export const DOC_VERSION = 3;   // 2: セットに label (ブラケットの位置)・bye、フェーズに seeds  3: セットに pre (枠の前の試合、2026-11-04)
export const GAME_ID = 1386;
export const LOWER_CLASS_NAME_PAT = /[B-JＢ-Ｊ]\s*クラス|(?<![A-Za-z])[B-J][\s_\-]*class(?![A-Za-z])/i;   // 下位クラスは B〜J
export const WINDOW_BEFORE_SEC = 3 * 86400;   // 3 日前までに始まった大会 (複数日の大会)
export const GRACE_AFTER_END_SEC = 12 * 3600;  // … で、endAt (無ければ開始) から 12 時間以内
export const EARLY_START_SEC = 6 * 3600;      // 開始予定の 6 時間前からも見る (予定より早くブラケットを始める大会・SPSP の自動開始。載るのは ACTIVE の部門だけ、2026-11-10)
export const STALE_SEC = 6 * 3600;             // ACTIVE のまま 6 時間動きが無い部門は載せない (主催者が閉じ忘れたもの)
export const STALE_RECHECK_SEC = 1800;         // 閉じ忘れと判定した部門を見直す間隔 (updatedAt は試合の報告で動かないので、セットの更新を見て決める)
export const REFRESH_MAX_AGE_SEC = 290;  // 5 分ごとの回で毎回取り直す (updatedAt は試合の報告で動かないので、実質これが更新間隔。5 分ちょうどだと時刻の揺れで 1 回おきになる)
export const ENDED_KEEP_SEC = 3600;            // ACTIVE でなくなってから残す時間 (通常の取得・ビルドに載るまでのつなぎ)
export const SET_CURSOR_MARGIN_SEC = 120;      // セットの続きは少し前から読み直す (時計のずれ)
export const MAX_REQUESTS_PER_RUN = 70;
// 選手ごとの小さいファイル (2026-11-21): 大きい部門 (篝火 = 1,500 人・3,000 セットで 1.4 MB) を丸ごと読むと、会場の回線では
// 「参加中の大会」が出るまでが遅い。その選手の試合と相手だけを slices/<部門>/<n>-<k>.json に分けて書く (k = uid % n)。
// 形は部門のファイルと同じ (entrants と sets がその組の人の分だけ、slice: [n, k])。n は一覧 (index.json) の summary.slices
export const SLICE_MIN_ENTRANTS = 100;        // これより小さい部門は分けない (部門のファイルが小さい)
export const SLICE_SIZE = 48;                 // 1 ファイルの人数の目安
export const SLICE_CAND_DEPTH = 3;            // 相手が未定の枠の候補を、前の試合を何段たどって入れるか (画面の CAND_DEPTH と同じ)
export const PENDING_MAX_SEC = 2 * 3600;      // 最初の取得の途中経過を続きに使う時間 (これより古ければ読み直す)

export const STRUCT_VERSION = 1;
export const STRUCT_KEEP_SEC = 10 * 86400;    // 構造を残す期間 (結果報告の受付は最長 8 日)
export const STRUCT_MAX_PER_RUN = 12;         // 1 回に構造を取るブロックの数 (残りは次の回)

export class FetchError extends Error {}

const LIST_QUERY = `query LiveTournaments($gameId: ID!, $cc: String!, $before: Timestamp!, $after: Timestamp!, $page: Int!, $perPage: Int!) {
  tournaments(query: {perPage: $perPage, page: $page, sortBy: "startAt desc",
                      filter: {videogameIds: [$gameId], countryCode: $cc, published: true, beforeDate: $before, afterDate: $after}}) {
    pageInfo { totalPages }
    nodes {
      id name slug url startAt endAt images(type: "profile") { url }
      events { id name slug state updatedAt startAt numEntrants isOnline videogame { id } }
    }
  }
}`;

const PHASES_QUERY = `query LivePhases($eid: ID!) {
  event(id: $eid) {
    phases {
      id name phaseOrder bracketType state numSeeds
      phaseGroups(query: {page: 1, perPage: 256}) { nodes { id displayIdentifier state bracketUrl } }
    }
  }
}`;

const ENTRANTS_QUERY = `query LiveEntrants($eid: ID!, $page: Int!, $perPage: Int!) {
  event(id: $eid) {
    entrants(query: {page: $page, perPage: $perPage}) {
      pageInfo { total totalPages }
      nodes { id name initialSeedNum participants { gamerTag user { id } } }
    }
  }
}`;

const SETS_QUERY = `query LiveSets($eid: ID!, $after: Timestamp, $page: Int!, $perPage: Int!) {
  event(id: $eid) {
    sets(page: $page, perPage: $perPage, sortType: RECENT, filters: {updatedAfter: $after, hideEmpty: false}) {
      pageInfo { total totalPages }
      nodes {
        id state round fullRoundText identifier winnerId startedAt completedAt updatedAt totalGames
        phaseGroup { id }
        slots { prereqType prereqId prereqPlacement entrant { id } standing { stats { score { value } } } }
        games { orderNum winnerId selections { entrant { id } character { id } } }
      }
    }
  }
}`;

const STRUCT_SETS_QUERY = `query LiveStructSets($pg: ID!, $page: Int!, $perPage: Int!) {
  phaseGroup(id: $pg) {
    sets(page: $page, perPage: $perPage, sortType: STANDARD, filters: {hideEmpty: false, showByes: true}) {
      pageInfo { totalPages }
      nodes { id round identifier wPlacement lPlacement winnerProgressionSeed { id } loserProgressionSeed { id } slots { prereqType prereqId prereqPlacement } }
    }
  }
}`;

const STRUCT_SEEDS_QUERY = `query LiveStructSeeds($pg: ID!, $page: Int!, $perPage: Int!) {
  phaseGroup(id: $pg) {
    seeds(query: {page: $page, perPage: $perPage}) {
      pageInfo { totalPages }
      nodes { id seedNum groupSeedNum entrant { id } progressionSource { originPlacement originOrder originPhaseGroup { id } } }
    }
  }
}`;

const STANDINGS_QUERY = `query LiveStandings($eid: ID!, $page: Int!, $perPage: Int!) {
  event(id: $eid) {
    standings(query: {page: $page, perPage: $perPage}) {
      pageInfo { total totalPages }
      nodes { placement isFinal entrant { id } }
    }
  }
}`;

// トーナメントの順位の区切り (1, 2, 3, 4, 5, 7, 9, 13, 17, 25, …)
const BUCKETS = (() => {
  const out = [1, 2, 3, 4];
  for (let k = 4; k < 1 << 16; k *= 2) out.push(k + 1, k + k / 2 + 1);
  return out;
})();

// 残り alive 人のうちの 1 人が取りうる最悪の順位 (alive が入る区切り)
export function worstPlacement(alive) {
  if (!(alive > 0)) return null;
  let best = 1;
  for (const b of BUCKETS) {
    if (b > alive) break;
    best = b;
  }
  return best;
}

export function isTargetEvent(ev) {
  return String(ev?.videogame?.id) === String(GAME_ID) || LOWER_CLASS_NAME_PAT.test(ev?.name || "");
}

export function inWindow(t, now) {
  const start = t.startAt || 0;
  const end = t.endAt || start;
  return start - EARLY_START_SEC <= now && now - Math.max(end, start) <= GRACE_AFTER_END_SEC && now - start <= WINDOW_BEFORE_SEC;
}

// start.gg の GraphQL を呼ぶ (間隔をあける・429 は待って再試行・複雑すぎるエラーは呼び出し側で perPage を下げる)
export function makeGql({ token, fetchImpl = fetch, minIntervalMs = 800, maxRequests = MAX_REQUESTS_PER_RUN, sleep = defaultSleep, log = () => {} }) {
  let last = 0;
  const client = async (query, variables) => {
    for (let attempt = 0; ; attempt++) {
      if (client.count >= maxRequests) throw new BudgetExceeded();
      const wait = last + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      client.count++;
      let res, body;
      try {
        res = await fetchImpl("https://api.start.gg/gql/alpha", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ query, variables }),
        });
        body = res.status === 200 ? await res.json() : null;
      } catch (e) {
        if (attempt >= 2) throw new FetchError(`network: ${e.message}`);
        await sleep(3000);
        continue;
      }
      if (res.status === 429 || res.status >= 500) {
        log(`start.gg ${res.status}, retry`);
        if (attempt >= 2) throw new FetchError(`start.gg ${res.status}`);
        await sleep(res.status === 429 ? 10000 : 3000);
        continue;
      }
      if (!body) throw new FetchError(`start.gg ${res.status}`);
      return body;
    }
  };
  client.count = 0;
  return client;
}

export class BudgetExceeded extends Error {}

function defaultSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function isComplexityError(body) {
  return (body?.errors || []).some((e) => /complexity/i.test(e.message || ""));
}

// ページを全部たどる (path = data からのキー列)。複雑すぎると言われたら perPage を半分にしてその位置から続ける。
// st = 途中の状態 { page, per, out, done } (渡せばその場で書き換える)。1 回の上限 (BudgetExceeded) で止まっても、同じ st を渡せば
// 続きから読む (大きい部門の最初の取得を何回かに分ける)。map = 1 件を残す形に直す (out に持つのはその結果)
export async function fetchAllNodes(gql, query, variables, path, perPage, st = {}, map = null) {
  st.out ||= [];
  st.per ||= perPage;
  st.page ||= 1;
  if (st.done) return st.out;
  for (;;) {
    const body = await gql(query, { ...variables, page: st.page, perPage: st.per });
    if (isComplexityError(body) && st.per > 2) {
      const done = (st.page - 1) * st.per;
      st.per = Math.max(2, Math.floor(st.per / 2));
      st.page = Math.floor(done / st.per) + 1;
      st.out.length = (st.page - 1) * st.per;
      continue;
    }
    let conn = body?.data;
    for (const k of path) conn = conn?.[k];
    if (!conn) throw new FetchError(`${path.join(".")}: ${JSON.stringify(body?.errors || body).slice(0, 300)}`);
    const nodes = conn.nodes || [];
    st.out.push(...(map ? nodes.map(map) : nodes));
    const totalPages = conn.pageInfo?.totalPages || 1;
    if (!nodes.length || st.page >= totalPages) { st.done = true; return st.out; }
    st.page++;
  }
}

export async function listTournaments(gql, countryCode, now) {
  const nodes = await fetchAllNodes(gql, LIST_QUERY,
    // beforeDate は終了予定 (endAt) で絞られるので、now にすると開催中の大会が落ちる。開始済みかどうかは inWindow で見る
    { gameId: GAME_ID, cc: countryCode, before: now + WINDOW_BEFORE_SEC, after: now - WINDOW_BEFORE_SEC }, ["tournaments"], 40);
  return nodes.filter((t) => inWindow(t, now));
}

async function fetchPhases(gql, eid) {
  const body = await gql(PHASES_QUERY, { eid });
  const ev = body?.data?.event;
  if (!ev) throw new FetchError(`phases of event ${eid}: ${JSON.stringify(body?.errors || body).slice(0, 300)}`);
  return [...(ev.phases || [])]
    .sort((a, b) => (a.phaseOrder || 0) - (b.phaseOrder || 0) || a.id - b.id)
    .map((p) => ({
      id: p.id, name: p.name, order: p.phaseOrder, type: p.bracketType, state: p.state, seeds: p.numSeeds ?? null, cls: LOWER_CLASS_NAME_PAT.test(p.name || ""),
      groups: (p.phaseGroups?.nodes || []).map((g) => ({ id: g.id, ident: g.displayIdentifier, state: g.state, url: g.bracketUrl })),
    }));
}

async function fetchEntrants(gql, eid, st) {
  const nodes = await fetchAllNodes(gql, ENTRANTS_QUERY, { eid }, ["event", "entrants"], 100, st);
  const out = {};
  for (const n of nodes) {
    const parts = n.participants || [];
    const solo = parts.length === 1 ? parts[0] : null;
    out[String(n.id)] = { name: n.name, tag: solo?.gamerTag ?? null, uid: solo?.user?.id ?? null, seed: n.initialSeedNum ?? null };
  }
  return out;
}

// 前回のセットに今回取れたセットを重ねる。start.gg はプールが始まる前の試合を仮の id ("preview_<プール>_<ラウンド>_<番号>") で返し、
// 始まると本物の id に変わる。仮の id のセットは差分の問い合わせに二度と出てこないので、同じプール・同じ識別子 (A, B, …) の
// 本物のセットがあれば仮の方を捨てる (残すと、進んだ後も「次 未定」が出る)
export function mergeSets(prev, fresh) {
  const sets = new Map((prev || []).map((s) => [String(s.id), s]));
  for (const s of fresh) sets.set(String(s.id), s);
  const real = new Set();
  for (const s of sets.values()) if (!String(s.id).startsWith("preview") && s.ident != null) real.add(`${s.pg}|${s.ident}`);
  return [...sets.values()]
    .filter((s) => !(String(s.id).startsWith("preview") && real.has(`${s.pg}|${s.ident}`)))
    .sort((a, b) => String(a.pg).localeCompare(String(b.pg)) || (a.round || 0) - (b.round || 0) || String(a.id).localeCompare(String(b.id)));
}

export function setRecord(s) {
  const slots = s.slots || [];
  const games = [...(s.games || [])].sort((a, b) => (a.orderNum || 0) - (b.orderNum || 0)).map((g) => {
    const c = {};
    for (const x of g.selections || []) c[String(x.entrant?.id)] = x.character?.id ?? null;
    return { w: g.winnerId ?? null, c };
  });
  return {
    id: s.id, pg: s.phaseGroup?.id ?? null, round: s.round ?? null, round_text: s.fullRoundText ?? null,
    ident: s.identifier ?? null, state: s.state ?? null,
    e: slots.map((sl) => sl?.entrant?.id ?? null),
    score: slots.map((sl) => sl?.standing?.stats?.score?.value ?? null),
    winner: s.winnerId ?? null, best_of: s.totalGames ?? null, bye: slots.some((sl) => sl?.prereqType === "bye"),
    // 枠の前の試合 [試合 ID, 1 = 勝者 / 2 = 敗者] (相手が未定のときの候補に使う。DOC_VERSION 3)
    pre: slots.map((sl) => (sl?.prereqType === "set" && sl.prereqId != null ? [String(sl.prereqId), sl.prereqPlacement ?? null] : null)),
    started_at: s.startedAt ?? null, completed_at: s.completedAt ?? null, updated_at: s.updatedAt ?? null,
    games: games.length ? games : null,
  };
}

async function fetchStandings(gql, eid, st) {
  const nodes = await fetchAllNodes(gql, STANDINGS_QUERY, { eid }, ["event", "standings"], 100, st);
  const out = {};
  for (const n of nodes) if (n.entrant?.id != null) out[String(n.entrant.id)] = [n.placement ?? null, !!n.isFinal];
  return out;
}

// 順位 (start.gg) と、残っている参加者の「最悪でもこの順位」、いま (敗退していれば最後に) いるプール。
// いるプール = その参加者の一番新しいセットのプール (相手待ち・未対戦のセットが一番新しい。次に始まった・終わった時刻の新しいもの)。
// フェーズの phaseOrder は作った順で、進む順とは限らない (TOP8 が TOP96 より前のことがある) ので使わない。
// 同じ部門の中の下位クラス (名前が LOWER_CLASS_NAME_PAT のフェーズ、phases[].cls) にいる参加者は本戦では敗退済み:
// 残り人数に数えない (place_min なし)。
export function applyStandings(doc, standings) {
  const elim = (doc.phases || []).some((p) => !p.cls && /ELIMINATION$/.test(p.type || ""));
  const clsPg = new Set();
  for (const p of doc.phases || []) if (p.cls) for (const g of p.groups || []) clsPg.add(String(g.id));
  const recency = (s) => (s.winner == null && !s.started_at ? Infinity : (s.completed_at || s.started_at || 0));
  const lastPg = {};
  for (const s of doc.sets || []) {
    const r = recency(s);
    for (const id of s.e || []) {
      if (id == null) continue;
      const k = String(id);
      if (!lastPg[k] || r >= lastPg[k][0]) lastPg[k] = [r, s.pg];
    }
  }
  let alive = 0;
  for (const [id, e] of Object.entries(doc.entrants || {})) {
    const [placement, final] = standings[id] || [null, false];
    e.placement = placement;
    e.final = final;
    e.pg = lastPg[id]?.[1] ?? null;
    e.in_class = e.pg != null && clsPg.has(String(e.pg));
    if (!final && !e.in_class) alive++;
  }
  const worst = elim ? worstPlacement(alive) : null;
  for (const e of Object.values(doc.entrants || {})) e.place_min = e.final || e.in_class ? null : worst;
  bracketLabels(doc);   // 敗者側のラベルは負けた人の順位から決まる
}

// ---- ブラケットの位置 (smash_database scripts/common/redownload_matches_v2.py の移植。数え方を変えるときは両方) ----
const CLASS_PHASE_RE = /\b[B-J][- ]?class\b|[B-JＢ-Ｊ][- ]?クラス/i;   // 下位クラスは B〜J (2026-11-06)
const BT_LABEL = { ROUND_ROBIN: "総当たり", SWISS: "スイスドロー", MATCHMAKING: "レート戦" };
const isBracket = (type) => !type || type === "DOUBLE_ELIMINATION" || type === "SINGLE_ELIMINATION";

function classLetter(name) {
  const m = (name || "").match(CLASS_PHASE_RE);
  return m ? m[0][0].replace(/[Ａ-Ｊ]/, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0)).toUpperCase() : null;
}
// プレイインを除いた実質の大きさ (2 の累乗ならそのまま、そうでなければ下の 2 の累乗)
function capacityOf(n) {
  if (!(n > 1)) return 1;
  let p = 1;
  while (p < n) p *= 2;
  return p === n ? n : p / 2;
}
// 順位の区切りの上端 1,2,3,4,6,8,12,16,24,…
export function placementBucket(p) {
  if (!(p > 0)) return null;
  if (p <= 4) return p;
  for (let k = 1; k <= 20; k++) {
    if (p <= 3 * 2 ** k) return 3 * 2 ** k;
    if (p <= 2 ** (k + 2)) return 2 ** (k + 2);
  }
  return null;
}
function losersTopX(fromFinal) {   // 敗者側決勝から数えて fromFinal 番目 (1 = 敗者側決勝) のラウンドで負けたときの区切り
  const w2w = fromFinal + 1;
  const k = Math.floor(w2w / 2);
  return w2w % 2 === 0 ? 3 * 2 ** (k - 1) : 2 ** (k + 1);
}

// 各セットに label を付ける。勝者側は全体のラウンド (フェーズを phaseOrder 順につなぎ、プレイインを除く) と本戦の大きさから、
// 敗者側は負けた人の順位の区切りから (まだ終わっていないセットは同じフェーズ・ラウンドの終わったセット、無ければラウンドから)。
// 下位クラスのフェーズは独立したブラケット (頭に "B-" など、大きさはそのフェーズの numSeeds)
export function bracketLabels(doc) {
  const phaseOf = {};
  for (const p of doc.phases || []) for (const g of p.groups || []) phaseOf[String(g.id)] = p;
  const info = new Map();
  const losersMax = {};   // フェーズ → 敗者側ラウンドの |round| の最大 (start.gg は敗者側決勝ほど絶対値が大きい: -4 … -10 = 敗者側決勝)
  let mainSeeds = 0;
  for (const s of doc.sets || []) {
    const p = phaseOf[String(s.pg)];
    if (!p) continue;
    if (!classLetter(p.name)) mainSeeds = Math.max(mainSeeds, p.seeds || 0);
    if (isBracket(p.type) && s.round < 0) losersMax[p.id] = Math.max(losersMax[p.id] || 0, -s.round);
    if (!isBracket(p.type) || s.bye || !(s.round > 0)) continue;
    let i = info.get(p.id);
    if (!i) info.set(p.id, (i = { order: p.order || 0, seeds: p.seeds || 0, counts: {}, se: p.type === "SINGLE_ELIMINATION", letter: classLetter(p.name) }));
    i.counts[s.round] = (i.counts[s.round] || 0) + 1;
  }
  let cumulative = 0;
  const mainOrder = [];
  // 本戦のフェーズは進む順 = 人数 (numSeeds) の多い順につなぐ。phaseOrder は作った順で、進む順とは限らない (TOP8 が TOP96 より前など)。
  // 本戦のフェーズに人数の分からないものがあれば phaseOrder のまま (smash_database の _phase_progress_key と同じ)
  const bySize = [...info.values()].every((i) => i.letter || i.seeds > 0);
  const key = (/** @type {any} */ i) => (bySize && !i.letter ? -i.seeds : 0);
  for (const [, i] of [...info.entries()].sort((a, b) => key(a[1]) - key(b[1]) || a[1].order - b[1].order || a[0] - b[0])) {
    const rounds = Object.keys(i.counts).map(Number).sort((a, b) => a - b);
    i.playIn = new Set();
    for (let k = 0; k < rounds.length - 1; k++) {   // 次のラウンドのちょうど 2 倍でない先頭のラウンドはプレイイン
      if (i.counts[rounds[k]] !== i.counts[rounds[k + 1]] * 2) i.playIn.add(rounds[k]);
      else break;
    }
    i.eff = rounds.filter((r) => !i.playIn.has(r));
    i.offset = i.letter ? 0 : cumulative;
    // 2 つ目以降の本戦のフェーズの勝者側 TOP N はそのフェーズ自身の大きさ (最初の有効ラウンドの試合数 × 2)。前のフェーズの足し上げは
    // 並列のブラケットや勝者側決勝の前で切れるプールでずれる (smash_database #119 own_size、2026-11-06)
    if (!i.letter) { if (mainOrder.length && i.eff.length) i.ownCap = 2 * i.counts[i.eff[0]]; cumulative += i.eff.length; mainOrder.push(i); }
  }
  // 本戦のフェーズから次のフェーズへ進む人数 (最後のフェーズは 2 = 決勝の 2 人)。敗者側決勝で負けた人はその次の順位
  mainOrder.forEach((i, k) => { i.advance = mainOrder[k + 1]?.seeds || 2; });
  const mainCap = capacityOf(mainSeeds);
  const ent = doc.entrants || {};
  const losersDone = {};   // "<フェーズ>:<ラウンド>" → 終わったセットの区切り
  const label = (s, pending) => {
    const p = phaseOf[String(s.pg)];
    if (!p || s.round == null) return null;
    const letter = classLetter(p.name);
    const pre = letter ? letter + "-" : "";
    if (!isBracket(p.type)) return BT_LABEL[p.type] ? pre + BT_LABEL[p.type] : null;
    const i = info.get(p.id);
    const se = !!i?.se;
    const cap = letter ? capacityOf(p.seeds || 0) : mainCap;
    if (s.round > 0) {
      if (!i) return null;
      if (se && !(cap > 1)) return null;
      if (i.playIn.has(s.round)) return `${pre}Winners TOP ${se ? placementBucket(p.seeds || 0) || cap * 2 : (i.ownCap ? i.ownCap * 2 : cap * 2)}`;
      const idx = i.eff.indexOf(s.round);
      if (idx < 0) return null;
      if (i.ownCap) return `${pre}Winners TOP ${Math.max(2, Math.floor(i.ownCap / 2 ** idx))}`;
      return `${pre}Winners TOP ${Math.max(2, Math.floor(cap / 2 ** (i.offset + idx)))}`;
    }
    if (s.round < 0) {
      if (se) return null;
      if (!letter) {
        const key = p.id + ":" + s.round;
        if (pending) { if (losersDone[key]) return `Losers TOP ${losersDone[key]}`; }
        else {
          const loser = (s.e || []).find((id) => id != null && String(id) !== String(s.winner));
          const e = loser != null ? ent[String(loser)] : null;
          const b = placementBucket(e?.placement);
          if (b) { losersDone[key] = b; return `Losers TOP ${b}`; }
        }
      }
      const fromFinal = (losersMax[p.id] || -s.round) + s.round + 1;
      const advance = letter ? 2 : info.get(p.id)?.advance || 2;
      return `${pre}Losers TOP ${losersTopX(fromFinal) * Math.max(1, advance / 2)}`;
    }
    return se ? null : `${pre}Grand Final`;
  };
  for (const s of doc.sets || []) if (s.winner != null) s.label = label(s, false);
  for (const s of doc.sets || []) if (s.winner == null) s.label = label(s, true);
}

// ACTIVE の部門を 1 つ取り直す (doc = 前回の出力か空のもの。その場で書き換える)。
// 最初の取得 (全員・全セット・順位) は大きい部門 (2,000 人規模) だと 1 回の上限に収まらない。途中の状態を doc._init に持ち、
// BudgetExceeded で止まったら呼び出し側がそれを pending/ に置いて次の回に続きから読む (2026-11-21、篝火 #16 が載らなかった)。
// 何回かに分けて読む間に動いたセットは、読み終えた次の回が「読み始めの時刻より後」を読み直して拾う (_sets_after = 読み始め)
export async function updateEvent(gql, doc, ev, tour, now) {
  const first = !doc.entrants || doc.v !== DOC_VERSION;
  const init = first ? (doc._init ||= { at: now, ent: {}, sets: {}, std: {} }) : null;
  const phases = await fetchPhases(gql, ev.id);
  const entrants = first || Object.keys(doc.entrants).length !== (ev.numEntrants || 0) ? await fetchEntrants(gql, ev.id, init?.ent) : doc.entrants;
  const cursor = doc._sets_after;
  const after = first || cursor == null ? null : Math.max(0, cursor - SET_CURSOR_MARGIN_SEC);
  const fresh = await fetchAllNodes(gql, SETS_QUERY, { eid: ev.id, after }, ["event", "sets"], 40, init?.sets, setRecord);
  const standings = await fetchStandings(gql, ev.id, init?.std);
  const sets = mergeSets(first ? [] : doc.sets, fresh);
  delete doc._init;
  Object.assign(doc, {
    v: DOC_VERSION, event_id: ev.id, event_name: ev.name, tournament_id: tour.id, tournament_name: tour.name,
    url: "https://www.start.gg/" + (ev.slug || ""), tournament_url: "https://www.start.gg" + (tour.url || ""),
    start_at: ev.startAt ?? null, num_entrants: ev.numEntrants ?? null, is_online: ev.isOnline ?? null,
    state: ev.state, phases, entrants,
    sets,
    _sets_after: init ? init.at : now, updated_at: now,
  });
  applyStandings(doc, standings);
  return doc;
}

/** その部門を何個に分けるか (0 = 分けない) */
export function sliceCount(doc) {
  const n = Object.values(doc?.entrants || {}).filter((e) => e.uid != null).length;
  return n >= SLICE_MIN_ENTRANTS ? Math.ceil(n / SLICE_SIZE) : 0;
}

/** 選手ごとの小さいファイル n 個 (k 番目 = uid % n === k の人の分)。入れるもの: その人の試合、相手が未定の枠の前の試合
 *  (SLICE_CAND_DEPTH 段)、それらに出てくる参加者。フェーズなど部門の情報はそのまま */
export function buildSlices(doc, n) {
  const { entrants = {}, sets = [], _sets_after, _init, ...head } = doc;
  const byId = new Map(sets.map((x) => [String(x.id), x]));
  const mine = new Map();   // 参加者 id → その人の試合
  for (const st of sets) for (const id of st.e || []) if (id != null) (mine.get(String(id)) || mine.set(String(id), []).get(String(id))).push(st);
  const out = Array.from({ length: n }, () => ({ ents: new Set(), sets: new Set() }));
  const walk = (b, st, k, depth) => {   // 枠 k の前の試合を入れ、そこも未定ならさらに前へ
    const pre = st.pre && st.pre[k];
    const ps = pre ? byId.get(String(pre[0])) : null;
    if (!ps || depth <= 0) return;
    b.sets.add(String(ps.id));
    (ps.e || [null, null]).forEach((id, j) => { if (id == null) walk(b, ps, j, depth - 1); });
  };
  for (const [id, e] of Object.entries(entrants)) {
    if (e.uid == null || !Number.isFinite(Number(e.uid))) continue;
    const b = out[Number(e.uid) % n];
    b.ents.add(id);
    for (const st of mine.get(id) || []) {
      b.sets.add(String(st.id));
      if (st.winner == null) (st.e || [null, null]).forEach((x, k) => { if (x == null) walk(b, st, k, SLICE_CAND_DEPTH); });
    }
  }
  return out.map((b, k) => {
    const ss = sets.filter((x) => b.sets.has(String(x.id)));
    for (const st of ss) for (const id of st.e || []) if (id != null) b.ents.add(String(id));
    const es = {};
    for (const id of Object.keys(entrants)) if (b.ents.has(id)) es[id] = entrants[id];
    return { ...head, slice: [n, k], entrants: es, sets: ss };
  });
}

function lastActivity(ev, doc) {
  let t = ev.updatedAt || 0;
  for (const s of doc?.sets || []) t = Math.max(t, s.updated_at || 0);
  return t;
}

function summary(doc, tour) {   // index.json の 1 件
  return {
    event_id: doc.event_id, event_name: doc.event_name, tournament_id: doc.tournament_id, tournament_name: doc.tournament_name,
    url: doc.url, tournament_url: doc.tournament_url, start_at: doc.start_at, num_entrants: doc.num_entrants,
    is_online: doc.is_online, image: tour?.images?.[0]?.url ?? null, ended: !!doc.ended_at, updated_at: doc.updated_at,
    ...(sliceCount(doc) ? { slices: sliceCount(doc) } : {}),   // 選手ごとの小さいファイルの数 (あるときだけ)
  };
}

// ---- ブロックの構造 (2026-11-05) ----
const idOrNull = (v) => (v == null ? null : String(v));

/** 構造の 1 ブロック分を取る。type = フェーズの bracketType */
export async function fetchStruct(gql, pg, meta, now) {
  const sets = await fetchAllNodes(gql, STRUCT_SETS_QUERY, { pg }, ["phaseGroup", "sets"], 60);
  const seeds = await fetchAllNodes(gql, STRUCT_SEEDS_QUERY, { pg }, ["phaseGroup", "seeds"], 100);
  return {
    v: STRUCT_VERSION, pg: String(pg), event_id: meta.event_id, phase_id: meta.phase_id, type: meta.type || null, group_state: meta.state ?? null, fetched_at: now,
    // [試合 ID, round, 記号, 勝ったときの順位, 負けたときの順位, 勝者の次のシード, 敗者の次のシード, [[枠の種類, 前の ID, 1 勝者 / 2 敗者] × 2]]
    sets: sets.map((x) => [String(x.id), x.round ?? null, x.identifier ?? null, x.wPlacement ?? null, x.lPlacement ?? null,
      idOrNull(x.winnerProgressionSeed?.id), idOrNull(x.loserProgressionSeed?.id),
      (x.slots || []).slice(0, 2).map((sl) => [sl?.prereqType ?? null, idOrNull(sl?.prereqId), sl?.prereqPlacement ?? null])]),
    // [シード ID, ブロックのシード順, 出場者 ID, [元のブロック, 順位, 同じ順位の中の順番] | null]
    seeds: seeds.map((x) => [String(x.id), x.groupSeedNum ?? x.seedNum ?? null, idOrNull(x.entrant?.id),
      x.progressionSource?.originPhaseGroup?.id != null ? [String(x.progressionSource.originPhaseGroup.id), x.progressionSource.originPlacement ?? null, x.progressionSource.originOrder ?? null] : null]),
  };
}

/** 構造を取る / 取り直すブロック。docs = 今回書いた部門。rec = _state.json の struct (pg → { at, n, st, eid })。
 *  開始した (state 2 か 3) で、速報のセットが仮の id でないブロック。取り直し = 速報に構造に無い試合 ID が出た (作り直し) か、ブロックが終わった */
export async function structWork(store, docs, rec) {
  const out = [];
  for (const doc of docs) {
    const ids = new Map();   // pg → 速報の試合 ID (仮でないもの)
    let preview = new Set();
    for (const st of doc.sets || []) {
      const pg = String(st.pg);
      if (String(st.id).startsWith("preview")) { preview.add(pg); continue; }
      (ids.get(pg) || ids.set(pg, new Set()).get(pg)).add(String(st.id));
    }
    for (const ph of doc.phases || []) for (const g of ph.groups || []) {
      const pg = String(g.id);
      if (!(g.state === 2 || g.state === 3) || preview.has(pg) || !ids.has(pg)) continue;
      const r = rec[pg];
      const live = ids.get(pg);
      const meta = { pg, event_id: doc.event_id, phase_id: ph.id, type: ph.type, state: g.state };
      if (!r) { out.push({ ...meta, why: "new" }); continue; }
      if (g.state === 3 && r.st !== 3) { out.push({ ...meta, why: "completed" }); continue; }
      if (live.size > (r.n || 0)) {
        // 速報の試合が増えた: 構造に無い ID があれば作り直された
        const cur = await store.get(`struct/${pg}.json`);
        const known = new Set((cur?.sets || []).map((x) => x[0]));
        if (!cur || [...live].some((id) => !known.has(id))) out.push({ ...meta, why: "rebuilt" });
        else r.n = live.size;
      }
    }
  }
  return out;
}

// 1 回分。store: { get(key) → obj|null, put(key, obj), del(key), list(prefix) → [key] }
export async function runLive({ gql, store, countryCode = "JP", now = Math.floor(Date.now() / 1000), log = () => {} }) {
  const state = (await store.get("_state.json")) || {};
  const prev = state.events || {};
  const staleSeen = state.stale || {};   // event_id → 閉じ忘れと判定した時刻
  const stale = {};
  const tours = await listTournaments(gql, countryCode, now);
  const structRec = state.struct || {};
  const written = [];
  const next = {};
  const work = [];
  let failed = 0;
  let deferred = 0;
  const pending = new Set();   // 最初の取得が途中の部門 (pending/<id>.json を残す)

  for (const t of tours) {
    for (const ev of t.events || []) {
      if (!isTargetEvent(ev)) continue;
      const key = String(ev.id);
      const p = prev[key];
      if (ev.state === "ACTIVE") {
        // 部門の updatedAt は試合の報告で動かない (2 日目の大会など) ので、古くても一度取ってセットの更新で決める。
        // 閉じ忘れと判定したものは STALE_RECHECK_SEC の間は取らない
        if (!p && now - (ev.updatedAt || 0) > STALE_SEC && staleSeen[key] && now - staleSeen[key] < STALE_RECHECK_SEC) {
          stale[key] = staleSeen[key];
          continue;
        }
        work.push({ key, ev, t, p, ending: false });
      } else if (p && !p.ended_at) {
        work.push({ key, ev, t, p, ending: true });                  // ACTIVE でなくなった: 最後に 1 回取り直す
      } else if (p && now - p.ended_at < ENDED_KEEP_SEC) {
        next[key] = p;
      }
    }
  }
  // 取り直す順: 初めての部門 → 終わった部門 → 古いものから
  work.sort((a, b) => (a.p ? 1 : 0) - (b.p ? 1 : 0) || (b.ending ? 1 : 0) - (a.ending ? 1 : 0) || (a.p?.refreshed_at || 0) - (b.p?.refreshed_at || 0));
  for (const w of work) {
    const { key, ev, t, p, ending } = w;
    // 終わったと出した部門が ACTIVE に戻った (ブラケットの開始し直しなど) ときは、updatedAt が同じでも取り直して ended を外す
    const unchanged = p && !p.ended_at && p.updated_at === ev.updatedAt && now - (p.refreshed_at || 0) < REFRESH_MAX_AGE_SEC;
    if (unchanged && !ending) { next[key] = p; continue; }
    // 最初の取得が途中のもの (pending/) があれば続きから。終わった部門 (ending) は続けない
    let doc = (p && (await store.get(`events/${key}.json`))) || (!p && !ending && (await store.get(`pending/${key}.json`))) || {};
    if (doc._init && now - (doc._init.at || 0) > PENDING_MAX_SEC) doc = {};   // 古すぎる途中経過は捨てて読み直す
    try {
      await updateEvent(gql, doc, ev, t, now);
    } catch (e) {
      if (e instanceof BudgetExceeded) {
        deferred++;
        if (p) next[key] = p;
        else if (doc._init?.ent?.out || doc._init?.sets?.out) { await store.put(`pending/${key}.json`, doc); pending.add(key); log(`${t.name} / ${ev.name}: first fetch continues next run (sets ${doc._init.sets?.out?.length || 0})`); }
        continue;
      }
      failed++;
      log(`${t.name} / ${ev.name}: ${e.message}`);
      if (p) next[key] = p;
      continue;
    }
    if (ending) doc.ended_at = now;
    else delete doc.ended_at;   // ACTIVE に戻った
    if (!ending && now - lastActivity(ev, doc) > STALE_SEC) { stale[key] = now; continue; }   // 動きが無い ACTIVE (閉じ忘れ)
    await store.put(`events/${key}.json`, doc);
    const nSlices = sliceCount(doc);
    if (nSlices) for (const sl of buildSlices(doc, nSlices)) await store.put(`slices/${key}/${nSlices}-${sl.slice[1]}.json`, sl);
    written.push(doc);
    const uids = [...new Set(Object.values(doc.entrants).map((e) => e.uid).filter((u) => u != null).map(String))];
    next[key] = { tournament_id: t.id, updated_at: ev.updatedAt, refreshed_at: now, ...(ending ? { ended_at: now } : {}),
                  summary: summary(doc, t), uids };
    log(`${t.name} / ${ev.name}: ${doc.sets.length} sets, ${Object.keys(doc.entrants).length} entrants${ending ? " (ended)" : ""}`);
  }
  // 開始したブロックの構造 (1 回だけ。作り直し・終わったときは取り直す)
  let structs = 0;
  const touched = new Set();
  try {
    for (const w of (await structWork(store, written, structRec)).slice(0, STRUCT_MAX_PER_RUN)) {
      const doc = await fetchStruct(gql, w.pg, w, now);
      await store.put(`struct/${w.pg}.json`, doc);
      const prevN = structRec[w.pg]?.n || 0;
      structRec[w.pg] = { at: now, n: Math.max(prevN, doc.sets.filter((x) => !(x[7] || []).some((sl) => sl[0] === "bye")).length), st: w.state, eid: String(w.event_id) };
      touched.add(String(w.event_id));
      structs++;
      log(`struct ${w.pg} (${w.why}): ${doc.sets.length} sets, ${doc.seeds.length} seeds`);
    }
  } catch (e) {
    if (!(e instanceof BudgetExceeded)) { failed++; log(`struct: ${e.message}`); }
  }
  for (const eid of touched) {
    const groups = {};
    for (const [pg, r] of Object.entries(structRec)) if (r.eid === eid) groups[pg] = r.at;
    await store.put(`struct/e${eid}.json`, { v: STRUCT_VERSION, event_id: eid, updated_at: now, groups });
  }
  // 古い構造 (STRUCT_KEEP_SEC を過ぎた) を消す
  for (const [pg, r] of Object.entries(structRec)) {
    if (now - (r.at || 0) <= STRUCT_KEEP_SEC) continue;
    await store.del(`struct/${pg}.json`);
    delete structRec[pg];
    if (!Object.values(structRec).some((x) => x.eid === r.eid)) await store.del(`struct/e${r.eid}.json`);
  }
  // 途中経過のうち、今回続きを置かなかったもの (読み終えた・ACTIVE でなくなった) は消す。
  // 上限で順番が回ってこなかった部門 (work にあるが触れていない) の分は残す
  const waiting = new Set(work.map((w) => w.key));
  for (const k of (await store.list("pending/"))) {
    const id = k.replace(/^pending\//, "").replace(/\.json$/, "");
    if (!pending.has(id) && (next[id] || !waiting.has(id))) await store.del(k);
  }
  // 選手ごとの小さいファイル: 消えた部門の分と、分ける数が変わる前の分を消す
  for (const k of (await store.list("slices/"))) {
    const [, id, name = ""] = k.split("/");
    const n = next[id]?.summary?.slices;
    if (!n || !name.startsWith(`${n}-`)) await store.del(k);
  }
  // 窓から外れた・ENDED_KEEP_SEC を過ぎた部門は消す
  for (const k of (await store.list("events/"))) {
    const id = k.replace(/^events\//, "").replace(/\.json$/, "");
    if (!next[id]) { await store.del(k); log(`removed ${k}`); }
  }
  // 一覧は _state.json に持っている概要から作る (部門のファイルは読み直さない)
  const events = [];
  const players = {};
  for (const key of Object.keys(next).sort((a, b) => a - b)) {
    const p = next[key];
    events.push(p.summary);
    for (const u of p.uids || []) (players[u] ||= []).push(p.summary.event_id);
  }
  await store.put("index.json", { v: DOC_VERSION, updated_at: now, events, players });
  await store.put("_state.json", { v: DOC_VERSION, updated_at: now, events: next, stale, struct: structRec });
  log(`tournaments in window ${tours.length}, events ${events.length}, structs ${structs}, requests ${gql.count ?? "?"}, failed ${failed}, deferred ${deferred}`);
  return { tournaments: tours.length, events: events.length, failed, deferred, structs };
}
