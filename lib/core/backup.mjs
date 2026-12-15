// 백업 (백그라운드 업로드, 또는 tensei upload)
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import { openStore } from "../stores.mjs";
import { log } from "../local.mjs";
import { t as tx } from "../i18n.mjs";
import { checkName, COMMIT_MESSAGE } from "./config.mjs";
import { at, brRel, FORMAT, mapPool, packRel } from "./format.mjs";
import { encName, keyContext } from "./keys.mjs";
import { pushSessionsFresh } from "./push.mjs";
import { batonOps, batonRemoves, fileGuard, readBaton, readBatonNamed, retryChanged } from "./records.mjs";
import { loadProgress, loadState, progressFile, sameRoot, stateKey, updateProgress, updateState } from "./state.mjs";
import { followRenameIn, machineDeletedHelp, machineGone, MachineRenamedError, markMachineGone, markSessionGone, readRenames, readTomb, renamedTo, sessionDeletedHelp, sessionGone } from "./tombstones.mjs";
import { cleanTitle, countMessages, extractCwd, resolveTitle } from "./transcript.mjs";

// ---------- 백업 (백그라운드 업로드, 또는 `tensei upload`) ----------

// 여러 세션을 커밋 하나로 올린다. entries: [{ sessionId, transcriptPath, cwd?, title?, revive? }]
// 반환: entries 순서대로 { status: "uploaded" | "unchanged" | "held-elsewhere" | "key-changed" | "no-transcript" | "deleted" | "machine-deleted", ... }
//   uploaded 일 때 label 은 저장소 이름(github.com/owner/repo 등)이다. 키·토큰은 들어 있지 않다.
//   written: 이번에 올린 조각 수 (0 이면 알릴 것이 없다), bytes/mtimeMs: 올린 대화 기록 파일의 크기·시각
//   key-changed: 다른 PC가 키를 바꿨다. 예전 키로 쓰면 아무도 못 읽는 파일이 생기므로 아무것도 올리지 않는다.
//   deleted: 이 세션은 저장소에서 지워졌다 (삭제 기록). 자동 백업은 되살리지 않는다.
//     revive: 사용자가 그 세션을 일부러 올렸다 (`tensei upload <ID>`, /tensei:upload, 대시보드). 삭제 기록을 지우고 처음부터 다 올린다.
//     revive 는 대화가 그대로여도 저장소를 본다 (다른 PC에서 지웠는지 이 PC는 모를 수 있다).
//   machine-deleted: 이 PC가 저장소에서 지워졌다. 다시 연결(`tensei join`)하기 전에는 아무것도 올리지 않는다.
// 저장소 오류(네트워크, 요청 한도 등)는 던진다. 커밋이 하나라 그때는 아무 세션도 올라가지 않은 것이다
// (끝까지 올린 조각은 진행 상황에 남아, 다음에 이어서 올린다).
// 올리는 사이 다른 PC가 이 PC의 세션을 지워 인덱스·삭제 기록이 바뀌었으면(STORE_CHANGED) 처음부터 다시 한다 (두 번까지).
// opts.onProgress({ sessionId, done, total }): 조각을 올릴 때마다. opts.patient: 요청 한도에 걸리면 기다렸다 이어 간다.
// 다른 PC가 이 PC의 이름을 바꿨으면(올리기 전에, 또는 올리는 사이에) 새 이름을 받아 써서(cfg.machine 도 바뀐다) 새 이름 아래로 다시 한다.
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {any[]} entries
 * @param {{ onProgress?: (p: any) => void, patient?: import("../types.mjs").OpenStoreOptions["patient"] }} [opts]
 */
export async function backupMany(cfg, entries, opts = {}) {
  for (let i = 0; ; i++) {
    try {
      return await backupManyOnce(cfg, entries, opts);
    } catch (e) {
      if (e.code !== "MACHINE_RENAMED" || i >= 2) throw e;
      const store = openStore(cfg, { patient: opts.patient });
      const { root } = await keyContext(cfg, store);
      await followRenameIn(cfg, store, root);
    }
  }
}

/**
 * @param {import("../types.mjs").Config} cfg
 * @param {any[]} entries
 * @param {{ onProgress?: (p: any) => void, patient?: import("../types.mjs").OpenStoreOptions["patient"] }} [opts]
 */
async function backupManyOnce(cfg, entries, { onProgress, patient } = {}) {
  const store = openStore(cfg, { patient });
  const results = new Map();
  const todo = [];
  for (const e of entries) {
    if (results.has(e.sessionId) || todo.some((t) => t.e.sessionId === e.sessionId)) continue;
    if (!e.sessionId || !e.transcriptPath || !fs.existsSync(e.transcriptPath)) {
      results.set(e.sessionId, { status: "no-transcript" });
      continue;
    }
    checkName(e.sessionId, "session");
    const st = fs.statSync(e.transcriptPath);
    const sk = stateKey(cfg, store, e.sessionId);
    const known = loadState()[sk];
    const prev = known?.deleted ? null : known;
    // 제목을 붙여 달라는 요청이 있으면 대화가 그대로여도 인덱스를 다시 쓴다 (제목이 같으면 아무것도 커밋하지 않는다).
    if (!e.revive && prev && prev.bytes === st.size && prev.mtimeMs === st.mtimeMs && !cleanTitle(e.title)) results.set(e.sessionId, { status: "unchanged", bytes: st.size, mtimeMs: st.mtimeMs });
    else todo.push({ e, st, sk, prev });
  }
  const finish = () => entries.map((e) => results.get(e.sessionId) ?? { status: "no-transcript" });
  if (!todo.length) return finish();
  await retryChanged(() => backupRemote(cfg, store, todo, results, onProgress));
  return finish();
}

async function backupRemote(cfg, store, todo, results, onProgress) {
  let root, keyId;
  try {
    ({ root, keyId } = await keyContext(cfg, store));
  } catch (err) {
    if (err.code !== "KEY_CHANGED") throw err;
    for (const t of todo) results.set(t.e.sessionId, { status: "key-changed", message: err.message, msg: err.msg, ...(err.params ? { params: err.params } : {}) });
    return;
  }

  // 이 PC의 이름이 바뀌었으면 예전 이름으로 올리지 않는다 (backupMany 가 새 이름을 받아 쓰고 다시 한다)
  const renamed = renamedTo((await readRenames(cfg, store, root)).r, cfg.machine);
  if (renamed) throw new MachineRenamedError(cfg.machine, renamed);

  // 저장소에서 지운 PC·세션은 올리지 않는다 (위 '삭제 기록')
  const { t: tomb } = await readTomb(cfg, store, root);
  if (machineGone(tomb, cfg.machine)) return machineDeletedResults(cfg, store, root, results, todo);
  const live = await liveSessions(cfg, store, root, tomb, todo, results);
  if (!live.length) return;

  const items = await pushItemsFor(cfg, store, root, live, results, onProgress);
  if (!items.length) return;

  await pushAndRecord(cfg, store, root, keyId, items, results);
}

// 이 PC가 지워졌다: 모르고 올려 둔 것을 치우고, 올리려던 세션 모두 machine-deleted 로 적는다.
async function machineDeletedResults(cfg, store, root, results, ts) {
  await machineDeletedHere(cfg, store, root, ts.map((t) => t.e.sessionId));
  for (const { e, st } of ts) results.set(e.sessionId, { status: "machine-deleted", message: machineDeletedHelp(cfg.machine), msg: { key: "help.machineDeleted", params: { machine: cfg.machine } }, bytes: st.size, mtimeMs: st.mtimeMs });
}

// 지워진 세션을 거른다: 자동 백업이면 deleted 로 적고 올려 둔 조각을 치운다. 일부러 다시 올리면(revive) 처음부터 올리도록 준비한다.
// 반환: 올릴 세션들
async function liveSessions(cfg, store, root, tomb, todo, results) {
  const live = [];
  for (const t of todo) {
    if (!sessionGone(tomb, cfg.machine, t.e.sessionId)) {
      live.push(t);
      continue;
    }
    if (!t.e.revive) {
      await removeLanded(cfg, store, root, t.sk, t.e.sessionId);
      markSessionGone(t.sk, t.e.sessionId);
      results.set(t.e.sessionId, { status: "deleted", message: sessionDeletedHelp(), msg: { key: "help.sessionDeleted", params: {} }, bytes: t.st.size, mtimeMs: t.st.mtimeMs });
      continue;
    }
    // 일부러 다시 올린다: 저장소에 조각이 없으므로 처음부터 다 올린다. 지운 뒤에 다시 올리다 끊긴 조각(같은 삭제 시각)만 이어서 쓴다.
    const deletedAt = tomb.sessions[cfg.machine][t.e.sessionId];
    t.revive = true;
    t.prev = null;
    updateProgress(t.sk, (p) => {
      if (p.reviveOf !== deletedAt) p.landed = {};
      p.reviveOf = deletedAt;
    });
    live.push(t);
  }
  return live;
}

// 바통을 읽어 다른 PC가 이어받은 세션은 held-elsewhere 로 거르고, 나머지 세션의 대화 기록을 읽어 pushSessions 에 넘길 항목을 만든다.
async function pushItemsFor(cfg, store, root, live, results, onProgress) {
  const batons = await mapPool(live, 4, (t) => readBatonNamed(cfg, store, root, t.e.sessionId));
  const items = [];
  for (const [n, t] of live.entries()) {
    const { e, st, sk } = t;
    const found = batons[n];
    const baton = found?.baton ?? null;
    // 다른 PC가 이 세션을 이어받았다면 올리지 않는다. 올리면 그쪽 최신 기록과 섞인다.
    if (baton && baton.holder !== cfg.machine) {
      results.set(e.sessionId, { status: "held-elsewhere", baton, bytes: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    // 바통이 없으면 이 PC가 가진다. 이 PC가 가진 바통이 0.1 평문으로 남아 있으면 이번에 암호화해 다시 쓴다
    // (평문 자리에는 이름 없는 자리표시만 남는다). 둘 다 조각·인덱스와 같은 커밋으로 보낸다.
    const extra = !baton ? batonOps(cfg, root, e.sessionId).ops : found.plain && cfg.key ? batonOps(cfg, root, e.sessionId, baton.from !== undefined ? { from: baton.from } : {}).ops : [];
    // 크기·시각은 읽기 전에 잰 값(st)을 기록한다. 읽는 사이 더 붙은 내용은 다음 번에 다시 올라간다.
    const buf = fs.readFileSync(e.transcriptPath);
    const text = buf.toString("utf8");
    items.push({
      t,
      machine: cfg.machine,
      sessionId: e.sessionId,
      buf,
      prev: sameRoot(t.prev, root) ? t.prev : null,
      sk,
      extra,
      revive: !!t.revive,
      onProgress: (p) => onProgress?.({ sessionId: e.sessionId, ...p }),
      makeMeta: (old) => ({
        cwd: e.cwd ?? old?.cwd ?? extractCwd(text),
        // 사용자가 붙인 제목(이번 또는 예전) > /rename > Claude Code 의 제목·요약 > 첫 요청 (위 '세션 제목' 참고)
        ...resolveTitle(e.title, old, text, e.sessionId),
        messages: countMessages(text),
        updatedAt: new Date().toISOString(),
        ...(old?.restoredFrom ? { restoredFrom: old.restoredFrom } : {}),
      }),
    });
  }
  return items;
}

// 올리고, 로컬 상태와 결과(uploaded·key-changed·machine-deleted)를 적는다.
async function pushAndRecord(cfg, store, root, keyId, items, results) {
  // 올리기 시작과 커밋·푸시마다 업로드 기록(upload.log)에 남긴다. 커밋 목록은 결과에도 담아 대시보드 활동 기록에 보인다.
  const commits = [];
  const onPlan = ({ files, bytes }) => log(tx("log.uploadStart", { count: items.length, files, mb: (bytes / 1048576).toFixed(1), store: store.label }));
  const onCommit = (c) => {
    commits.push(c);
    log(tx(c.intermediate ? "log.commitIntermediate" : "log.commit", { sha: c.sha || "-", files: c.files, removed: c.removed }));
    log(tx("log.pushed", { branch: c.branch ?? "-", sha: c.sha || "-", store: store.label }));
  };
  let rs;
  try {
    rs = await pushSessionsFresh(cfg, store, root, keyId, items, { onCommit, onPlan });
  } catch (err) {
    // 올리는 사이 다른 PC가 이 PC를 지웠다: 인덱스는 쓰지 않았다. 그 사이 저장소에 닿은 조각·바통을 치운다.
    if (err.code === "MACHINE_DELETED") return machineDeletedResults(cfg, store, root, results, items.map((it) => it.t));
    // 올리는 사이 키가 바뀌었다: 아무것도 커밋하지 않았다 (GitLab 은 바뀌기 전에 커밋한 조각만 예전 위치에 남는다. 인덱스에 없어 아무도 읽지 않는다).
    if (err.code !== "KEY_CHANGED") throw err;
    for (const it of items) results.set(it.sessionId, { status: "key-changed", message: err.message, msg: err.msg, ...(err.params ? { params: err.params } : {}) });
    return;
  }
  recordUploaded(store, root, items, rs, commits, results);
}

// 다 올린 세션의 로컬 상태를 적고, 다시 살린 세션의 표시를 지우고, uploaded 결과를 적는다.
function recordUploaded(store, root, items, rs, commits, results) {
  updateState((s) => {
    for (const [n, it] of items.entries()) s[it.sk] = { bytes: it.t.st.size, mtimeMs: it.t.st.mtimeMs, hashes: rs[n].hashes, packed: rs[n].packed, root, fmt: FORMAT };
  });
  for (const [n, it] of items.entries()) {
    const r = rs[n];
    if (it.revive) {
      // 다시 지우면 다시 알리도록 '지운 세션' 알림 표시를 지운다
      fs.rmSync(progressFile(it.sk).replace(/\.json$/, ".gone"), { force: true });
      updateProgress(it.sk, (p) => {
        delete p.reviveOf;
      });
    }
    results.set(it.sessionId, { status: "uploaded", meta: r.meta, written: r.committed ? r.written : 0, committed: r.committed, label: store.label, bytes: it.t.st.size, mtimeMs: it.t.st.mtimeMs, commits: r.committed ? commits : [], ...(it.revive ? { revived: true } : {}) });
  }
}

// 지운 세션을 이 PC가 모르고 올리던 중이었으면 (폴더·GitLab 은 조각이 바로 저장소에 닿는다), 올려 둔 조각을 치운다.
// 인덱스에 없는 조각이라 아무도 읽지 않지만, 지운 세션의 흔적을 남기지 않으려는 것이다. 실패해도 넘어간다.
// 지워진 뒤에 이 PC가 쓴 바통(이 PC가 가진 것)도 함께 치운다 (지우기는 그 PC가 가진 바통을 지운다. 위 '지우기').
async function removeLanded(cfg, store, root, sk, sessionId) {
  if (store.kind === "github") return; // GitHub 은 조각이 커밋 전 blob 이고, 바통도 확인을 거친 커밋 하나로만 닿는다
  const p = loadProgress(sk);
  const landed = p && p.root === root && p.fmt === FORMAT ? Object.keys(p.landed ?? {}) : [];
  const rel = (k) => (k[0] === "p" ? packRel(cfg.machine, sessionId, Number(k.slice(1))) : brRel(cfg.machine, sessionId, Number(k.slice(1))));
  const ops = landed.filter((k) => /^[ps]\d+$/.test(k)).map((k) => ({ path: encName(cfg, at(root, rel(k))), remove: true }));
  try {
    if ((await readBaton(cfg, store, root, sessionId))?.holder === cfg.machine) ops.push(...batonRemoves(root, sessionId).map((path) => ({ path, remove: true })));
    if (ops.length) await store.writeBatch(ops, COMMIT_MESSAGE);
  } catch {
    /* 못 치워도 인덱스에 없어 아무도 읽지 않는다 */
  }
}

// 이 PC가 저장소에서 지워졌다 (올리기 전에, 또는 올리는 사이에 알았다).
// 모르고 올려 둔 것을 치우고(아래 sweepMachine), 로컬에 적는다 (그 뒤로 훅은 저장소를 읽지 않고 알림만 한다).
// ids: 이번에 올리려던 세션들 (그 바통을 이 PC가 다시 썼을 수 있다)
export async function machineDeletedHere(cfg, store, root, ids = []) {
  await sweepMachine(cfg, store, root, cfg.machine, ids).catch(() => {});
  markMachineGone(store, cfg.machine);
}

// 지운 PC 아래(machines/<PC>/)에 남은 것을 모두, 그리고 ids 중 그 PC가 가진 바통을 커밋 하나로 지운다.
// 다른 PC가 이 PC를 지우는 사이 이 PC가 올리던 조각(폴더·GitLab 은 조각이 바로 저장소에 닿는다)이 남아
// 지운 PC가 컴퓨터 목록에 다시 나타나지 않게 한다. 삭제 기록에 그 PC가 있을 때만, 그리고 커밋 직전까지
// 삭제 기록이 그대로일 때만 지운다 (그 사이 다시 연결(join)했으면 새로 올린 것을 지우지 않는다).
async function sweepMachine(cfg, store, root, machine, ids = []) {
  const tomb = await readTomb(cfg, store, root);
  if (!machineGone(tomb.t, machine)) return;
  const files = await store.listAll(at(root, `machines/${machine}`));
  const batons = (await mapPool(ids, 4, async (id) => ((await readBaton(cfg, store, root, id).catch(() => null))?.holder === machine ? id : null))).filter(Boolean);
  if (!files.length && !batons.length) return;
  const guard = fileGuard(store, [{ name: tomb.name, allowed: [tomb.raw] }]);
  const batch = store.batch({ message: COMMIT_MESSAGE, beforeCommit: guard });
  for (const f of files) batch.remove(f, { known: true });
  for (const id of batons) for (const p of batonRemoves(root, id)) batch.remove(p);
  await batch.commit();
}

// 세션 하나만 올린다 (backupMany 의 줄임).
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {any} entry
 * @param {{ onProgress?: (p: any) => void, patient?: import("../types.mjs").OpenStoreOptions["patient"] }} [opts]
 */
export async function backup(cfg, entry, opts) {
  return (await backupMany(cfg, [entry], opts))[0];
}
