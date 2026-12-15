// 세션 조각을 저장소에 올리기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import { withLock } from "../local.mjs";
import { COMMIT_MESSAGE } from "./config.mjs";
import { at, brotliFormat, brRel, CHUNK, chunksOf, FORMAT, hash, PACK, packedOf, packRel, partKey, partRel, sealChunk, sealFile } from "./format.mjs";
import { assertSameKey, encName } from "./keys.mjs";
import { slimTranscript } from "./slim.mjs";
import { fileGuard, readIndexFile, sameDevice, StoreChangedError, thisDevice } from "./records.mjs";
import { INDEX_LOCK, loadProgress, updateProgress } from "./state.mjs";
import { MachineDeletedError, machineGone, MachineRenamedError, readRenames, readTomb, renamedTo, sessionGone, tombOp } from "./tombstones.mjs";

// 올릴 파일 정하기. parts·hashes: 이번 대화 기록의 조각과 해시, prev: 지난번에 다 올린 기록 (로컬 상태)
// 반환: { packed(묶음 수), committedHashes, unitHash(파일 열쇠 → 해시), need: [{ key, chunks, raw }] }
//   파일 열쇠: "p<g>" 묶음 g, "s<i>" 낱 조각 i. 진행 상황(landed)도 이 열쇠로 적는다.
export function planUnits(parts, hashes, prev) {
  const n = parts.length;
  const full = n - (parts[n - 1].length < CHUNK ? 1 : 0);
  const packed = Math.floor(full / PACK);
  const committedHashes = brotliFormat(prev?.fmt) ? prev.hashes ?? [] : [];
  const prevPacked = prev?.fmt === FORMAT ? Math.max(0, Number(prev.packed) || 0) : 0;
  const unitHash = {};
  const need = [];
  for (let g = 0; g < packed; g++) {
    const chunks = Array.from({ length: PACK }, (_, k) => g * PACK + k);
    const key = `p${g}`;
    unitHash[key] = hash(Buffer.from(chunks.map((c) => hashes[c]).join(",")));
    if (g >= prevPacked || chunks.some((c) => hashes[c] !== committedHashes[c])) need.push({ key, chunks, raw: PACK * CHUNK });
  }
  for (let i = packed * PACK; i < n; i++) {
    const key = `s${i}`;
    unitHash[key] = hashes[i];
    if (i < prevPacked * PACK || hashes[i] !== committedHashes[i]) need.push({ key, chunks: [i], raw: parts[i].length });
  }
  return { packed, committedHashes, unitHash, need };
}

// ---------- 세션 올리기 ----------
//
// 여러 세션의 대화 기록을 이 PC(machine) 아래로 한 번에 올린다. 백업과 이어받기가 함께 쓴다.
// 자동 백업은 이 PC의 바뀐 세션을 모두 모아 커밋 하나로 보낸다 (턴마다·세션마다 커밋하지 않는다).
//   1. 세션마다 다 올린 기록(prev.hashes, prev.packed)과 달라진 파일(묶음 또는 끝부분 조각)만 고른다.
//      새로 찬 묶음은 올리고 그 자리의 낱 조각은 지운다. 예전 형식(.part)으로 올렸던 세션이면 모두 새 형식으로.
//   2. 그중 지난번에 올리다 끊긴 조각(진행 상황의 landed)은 건너뛰고, 나머지를 올린다. 하나 올릴 때마다 진행 상황을 적는다.
//   3. 인덱스 잠금을 잡고 인덱스를 한 번 읽어 세션 정보를 모두 고친 뒤, 조각·인덱스·바통(extra)·지울 파일을 커밋 하나로 보낸다.
//      인덱스는 이 마지막 커밋에서만 바뀌므로, 목록에 보이는 세션은 늘 끝까지 올라가 있다.
//   4. 커밋 직전마다(GitLab 은 중간 커밋 때도) 키 표식을 다시 읽어, 올리기 시작할 때와 같은지 확인한다.
//      그 사이 키가 바뀌었으면(다른 PC의 `tensei rekey`) 예전 키·예전 위치로 쓰지 않고 KEY_CHANGED 로 멈춘다.
// items: [{ machine, sessionId, buf, prev, sk, makeMeta, extra?, onProgress? }] (machine 은 모두 같다)
// keyId: 올리기 시작할 때 확인한 키 표식의 keyId (표식이 없는 저장소면 null)
// opts.onCommit({ sha, branch, files, removed, intermediate }): 저장소에 커밋이 하나 들어갈 때마다 (폴더는 부르지 않는다)
// opts.onPlan({ files, bytes }): 올릴 파일을 정한 뒤 한 번 (원문 기준 크기)
// 반환: items 순서대로 { hashes, packed, meta, written(이번 커밋에 들어간 파일 수), committed(저장소를 바꿨는지) }
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {import("../types.mjs").Store} store
 * @param {string} root
 * @param {string | null} keyId
 * @param {any[]} items
 * @param {{ onCommit?: (c: import("../types.mjs").CommitInfo) => void, onPlan?: (p: { files: number, bytes: number }) => void }} [opts]
 */
async function pushSessions(cfg, store, root, keyId, items, { onCommit, onPlan } = {}) {
  const machine = items[0].machine;
  const unitPath = (it, key) => encName(cfg, at(root, key[0] === "p" ? packRel(machine, it.sessionId, Number(key.slice(1))) : brRel(machine, it.sessionId, Number(key.slice(1)))));
  planPushItems(store, root, items);
  onPlan?.({ files: items.reduce((a, it) => a + it.need.length, 0), bytes: items.reduce((a, it) => a + it.bytesToSend, 0) });
  // 인덱스를 읽은 뒤에만 채운다 (state.guard): 커밋 직전에 인덱스·삭제 기록이 읽은 그대로인지 (그 사이 다른 PC가 이 PC의 세션을 지웠는지)
  const state = { guard: null };
  const stillThere = stillThereCheck(cfg, store, root, machine, items);
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    onCommit,
    beforeCommit: async () => {
      await assertSameKey(store, root, keyId);
      await (state.guard ?? stillThere)();
    },
    onLanded: (tag, info) => {
      if (typeof tag?.item !== "number") return;
      const it = items[tag.item];
      it.landed[tag.unit] = { h: it.unitHash[tag.unit], ...info };
      it.done++;
      it.save();
      it.report();
    },
  });

  await uploadUnits(cfg, batch, items, unitPath);

  return withLock(INDEX_LOCK, () => commitIndex(cfg, store, root, machine, items, batch, unitPath, state));
}

// 1단계(계획): 세션마다 조각·해시를 만들고 올릴 파일을 정한 뒤, 진행 상황(landed)과 저장·알림 함수를 붙인다.
function planPushItems(store, root, items) {
  for (const it of items) {
    // 저장소에 올리는 것은 늘 덜어 낸 기록이다 (그림·화면용 사본을 뺀다. lib/core/slim.mjs).
    // 백업·이어받기 모두 여기를 지나므로, 어느 길로 올려도 같은 모양이 된다.
    it.buf = slimTranscript(it.buf);
    it.parts = chunksOf(it.buf);
    it.hashes = it.parts.map(hash);
    Object.assign(it, planUnits(it.parts, it.hashes, it.prev));
    let prog = loadProgress(it.sk);
    if (!prog || prog.root !== root || prog.fmt !== FORMAT || prog.kind !== store.kind) prog = { ...prog, root, fmt: FORMAT, kind: store.kind, landed: {} };
    it.landed = prog.landed ?? {};
    it.done = 0;
    it.total = it.need.length;
    it.bytesToSend = it.need.reduce((a, u) => a + u.raw, 0);
    it.save = () =>
      updateProgress(it.sk, (p) => {
        Object.assign(p, { root, fmt: FORMAT, kind: store.kind, landed: it.landed, running: { done: it.done, total: it.total, at: Date.now(), pid: process.pid } });
      });
    it.report = () => it.onProgress?.({ done: it.done, total: it.total });
  }
}

// 인덱스를 읽기 전, 조각을 쓰는 동안(폴더는 파일마다, GitLab 은 중간 커밋마다) 부르는 확인: 그 사이 이 PC나 올리는 세션이 지워졌으면 더 쓰지 않는다.
//   이 PC가 지워졌으면 MACHINE_DELETED (부른 쪽이 이미 쓴 것을 치운다), 세션이 지워졌으면 STORE_CHANGED (다시 하며 올려 둔 조각을 치운다).
// 이 PC의 이름이 바뀌었으면 MACHINE_RENAMED (예전 이름 아래로 더 쓰지 않는다. 부른 쪽이 새 이름을 받아 쓰고 다시 한다).
function stillThereCheck(cfg, store, root, machine, items) {
  return async () => {
    const { t } = await readTomb(cfg, store, root);
    if (machineGone(t, machine)) throw new MachineDeletedError(machine);
    if (items.some((it) => !it.revive && sessionGone(t, machine, it.sessionId))) throw new StoreChangedError();
    const to = renamedTo((await readRenames(cfg, store, root)).r, machine);
    if (to) throw new MachineRenamedError(machine, to);
  };
}

// 2단계(올리기): 지난번에 올려 둔 파일은 다시 쓰고(reuse), 나머지 조각을 봉인해 올린다.
async function uploadUnits(cfg, batch, items, unitPath) {
  for (const it of items) {
    it.save();
    it.report();
  }
  try {
    for (const [j, it] of items.entries()) {
      for (const u of it.need) {
        const l = it.landed[u.key];
        if (l?.h === it.unitHash[u.key]) {
          // 지난번에 올려 둔 파일 (GitHub 은 커밋 전 blob, GitLab 은 이미 커밋된 파일, 폴더는 이미 쓴 파일)
          batch.reuse(unitPath(it, u.key), l);
          it.done++;
          continue;
        }
        const raw = u.chunks.length === 1 ? it.parts[u.chunks[0]] : Buffer.concat(u.chunks.map((c) => it.parts[c]));
        await batch.put(unitPath(it, u.key), sealChunk(cfg, raw), { item: j, unit: u.key });
      }
    }
  } finally {
    // 실패해도 이미 보낸 조각(GitHub 은 동시에 4개)이 끝나기를 기다린다. 그래야 올라간 조각이 모두 진행 상황에 적힌 뒤에
    // 이 업로드가 끝난다 (늦게 끝난 조각이 다음 업로드의 진행 상황을 덮어쓰거나, 적히지 않아 다시 올라가지 않게).
    await batch.flush().catch(() => {});
  }
  await batch.flush();
}

// 3단계(커밋, 인덱스 잠금 안에서): 인덱스·삭제 기록·이름 기록을 읽어 확인하고, 세션 정보를 고쳐 커밋 하나로 보낸다.
async function commitIndex(cfg, store, root, machine, items, batch, unitPath, state) {
  const { index, name: indexName, raw: indexRaw } = await readIndexFile(cfg, store, root, machine);
  // 인덱스 다음에 삭제 기록을 읽는다. 그 사이 다른 PC가 지웠으면 (둘은 커밋 하나로 함께 바뀐다) 여기서 보인다.
  const tomb = await readTomb(cfg, store, root);
  // 올리는 사이 이 PC가 지워졌다: 인덱스를 쓰지 않는다 (부른 쪽이 그 사이 쓴 조각·바통을 치운다).
  if (machineGone(tomb.t, machine)) throw new MachineDeletedError(machine);
  // 이름 기록도 읽어 둔다. 그 사이 이 PC의 이름이 바뀌었으면 예전 이름 아래 인덱스를 쓰지 않는다.
  // (인덱스가 아직 없던 PC의 첫 업로드는 인덱스 확인만으로는 이름 바꾸기를 알아보지 못하므로 이 파일도 커밋 직전까지 확인한다.)
  const ren = await readRenames(cfg, store, root);
  const renamed = renamedTo(ren.r, machine);
  if (renamed) throw new MachineRenamedError(machine, renamed);
  const revived = reviveSessions(tomb, machine, items);
  const { out, extras, removes, changed } = updateIndexSessions(cfg, root, machine, index, items, unitPath, revived);
  if (changed) {
    const sealed = sealFile(cfg, Buffer.from(JSON.stringify(index)));
    const tombW = revived ? tombOp(cfg, root, tomb.t) : null;
    state.guard = fileGuard(store, [
      { name: indexName, allowed: [indexRaw, sealed] },
      { name: tomb.name, allowed: [tomb.raw, ...(tombW ? [tombW.buf] : [])] },
      { name: ren.name, allowed: [ren.raw] },
    ]);
    // 바통(extra)은 확인(guard)을 세운 뒤에 쓴다. 폴더·GitLab 은 put 이 바로(중간 커밋으로) 닿을 수 있어,
    // 그 사이 이 세션·PC가 지워졌다면 지운 세션의 바통을 다시 만들지 않게 쓰기 전에 확인한다.
    for (const o of extras) await batch.put(o.path, o.buf, "extra");
    for (const p of removes) batch.remove(p);
    if (tombW) await batch.put(tombW.path, tombW.buf, "deleted");
    await batch.put(indexName, sealed, "index");
    await batch.commit();
  }
  return out;
}

// 다시 살리는(revive) 세션의 삭제 기록을 지운다. 살린 세션이 있으면 true.
function reviveSessions(tomb, machine, items) {
  let revived = false;
  for (const it of items) {
    if (!sessionGone(tomb.t, machine, it.sessionId)) continue;
    // 올리기 시작한 뒤에 지워졌다: 지난번 기록에 기대 바뀐 조각만 올렸으므로 그대로 쓰면 반쪽 세션이 된다. 처음부터 다시.
    if (!it.revive) throw new StoreChangedError();
    delete tomb.t.sessions[machine][it.sessionId];
    if (!Object.keys(tomb.t.sessions[machine]).length) delete tomb.t.sessions[machine];
    revived = true;
  }
  return revived;
}

// 인덱스의 세션 정보를 고치고, 함께 보낼 바통(extras)과 지울 파일(removes)을 모은다.
function updateIndexSessions(cfg, root, machine, index, items, unitPath, revived) {
  const out = [];
  const extras = [];
  const removes = [];
  let changed = revived;
  for (const it of items) {
    const { sessionId, parts, need, extra = [] } = it;
    const old = index.sessions[sessionId];
    const meta = { ...it.makeMeta(old), sessionId, machine, bytes: it.buf.length, parts: parts.length, packed: it.packed, chunkFormat: FORMAT };
    const same = old && !need.length && !extra.length && ["bytes", "parts", "packed", "chunkFormat", "messages", "title", "titleSource", "cwd"].every((f) => old[f] === meta[f]);
    if (same) {
      out.push({ hashes: it.hashes, packed: it.packed, meta: old, written: 0, committed: false });
      continue;
    }
    if (!brotliFormat(old?.chunkFormat)) {
      // 예전 형식 조각을 지운다. 인덱스에 없더라도 (예전 훅이 올리다 끊긴 조각) 같은 번호 범위는 함께 치운다.
      for (let i = 0; i < Math.max(old?.parts ?? 0, parts.length); i++) removes.push(at(root, `${partRel(machine, sessionId, i)}.enc`), partKey(root, machine, sessionId, i));
    } else {
      // 묶음에 들어간 낱 조각, 기록이 줄어 남는 조각·묶음(드문 경우)을 지운다.
      const oldP = packedOf(old), oldParts = Math.max(old.parts ?? 0, it.committedHashes.length);
      for (let i = oldP * PACK; i < oldParts; i++) if (i < it.packed * PACK || i >= parts.length) removes.push(unitPath(it, `s${i}`));
      for (let g = it.packed; g < oldP; g++) removes.push(unitPath(it, `p${g}`));
    }
    index.sessions[sessionId] = meta;
    extras.push(...extra);
    changed = true;
    // written: 이번 커밋에 들어간 파일 수 (지난번에 올려 두었던 것 포함)
    out.push({ hashes: it.hashes, packed: it.packed, meta, written: need.length, committed: true });
  }
  // 이 PC의 운영체제와 홈 폴더 (대시보드가 다른 PC를 부르고 경로를 제안할 때 쓴다). 인덱스에 함께 적으므로 다른 기록처럼 암호화된다.
  // 따로 커밋하지 않는다: 어차피 인덱스를 쓰는 커밋(changed)에만 실어 보낸다. 예전 플러그인은 index.sessions 만 읽으므로 모르는 칸은 무시된다.
  if (changed && machine === cfg.machine) {
    const dev = thisDevice();
    if (!sameDevice(index.device, dev)) index.device = dev;
  }
  return { out, extras, removes, changed };
}

// pushSessions 를 부르고, 끝나면 진행 상황을 비운다.
// GitHub 에서 지난번에 만들어 둔 blob 이 없어졌으면 (오래 묵으면 GitHub 이 치운다) 처음부터 한 번 더 올린다.
export async function pushSessionsFresh(cfg, store, root, keyId, items, opts = {}) {
  let r;
  try {
    try {
      r = await pushSessions(cfg, store, root, keyId, items, opts);
    } catch (e) {
      if (e.code !== "TREE_FAILED") throw e;
      for (const it of items) {
        updateProgress(it.sk, (p) => {
          p.landed = {};
        });
      }
      r = await pushSessions(cfg, store, root, keyId, items, opts);
    }
  } catch (e) {
    // 실패해도 '올리는 중' 표시는 지운다 (올려 둔 조각(landed)은 남겨 다음에 이어서 올린다).
    for (const it of items) {
      updateProgress(it.sk, (p) => {
        p.running = null;
      });
    }
    throw e;
  }
  for (const it of items) {
    updateProgress(it.sk, (p) => {
      p.landed = {};
      p.running = null;
    });
  }
  return r;
}
