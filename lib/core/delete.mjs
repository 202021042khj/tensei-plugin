// 저장소에서 세션·PC 지우기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import { openStore } from "../stores.mjs";
import { withLock, WORKER_LOCK } from "../local.mjs";
import { coded } from "../errors.mjs";
import { checkName, COMMIT_MESSAGE, isName } from "./config.mjs";
import { at, indexKey, mapPool, sealFile } from "./format.mjs";
import { assertSameKey, encName, keyContext } from "./keys.mjs";
import { batonRemoves, fileGuard, hasOwn, readBaton, readIndex, readIndexFile, retryChanged } from "./records.mjs";
import { INDEX_LOCK, stateKey } from "./state.mjs";
import { markMachineGone, markSessionGone, readTomb, tombOp } from "./tombstones.mjs";
import { shownTitle } from "./transcript.mjs";

// ---------- 지우기 ----------
//
// 저장소에서 세션 하나, 또는 PC 하나의 기록을 모두 지운다 (`tensei delete`, 대시보드). 모델이 부르는 MCP 도구로는 두지 않는다.
// - 대화 기록 파일(~/.claude/projects)은 어느 PC에서도 건드리지 않는다. 저장소의 백업만 지운다.
// - GitHub·GitLab 은 커밋 하나로 지운다 (폴더는 한 번에). Git 이력에는 지운 파일이 (암호화된 채로) 남는다. 이력은 고쳐 쓰지 않는다.
// - 삭제 기록(deleted.json)에 적어, 그 PC의 자동 백업이 몰래 되살리지 않게 한다 (위 '삭제 기록').
// - 이 PC의 것을 지울 때는 업로드 잠금을 잡는다 (키 교체와 같이). 올리는 중인 업로드가 끝나기를 기다렸다가 지우므로
//   반쯤 올라간 세션이 남지 않는다. 다른 PC가 그 사이 올리면, 그쪽이 커밋 직전에 인덱스·삭제 기록이 바뀐 것을 알아보고 다시 한다.
// - 지우는 쪽도 읽은 인덱스·삭제 기록이 커밋 직전까지 그대로인지 확인하고, 아니면 처음부터 다시 한다 (세 번까지).


// 이 PC의 것을 지울 때만 업로드 잠금을 잡는다 (다른 PC의 기록은 이 PC의 업로드와 겹치지 않는다).
function deleting(cfg, machine, fn) {
  const run = () => retryChanged(fn);
  return machine === cfg.machine ? withLock(WORKER_LOCK, () => withLock(INDEX_LOCK, run), { wait: 10 * 60 * 1000, busyKey: "err.deleteBusy", busyCode: "DELETE_BUSY" }) : run();
}

// 세션 하나를 지운다: 그 PC 아래의 조각(형식·이름 상관없이 그 세션 폴더 전체), 인덱스 항목(제목 포함), 바통(암호문과 0.1 PC용 자리표시).
// 바통은 그 PC가 가졌거나 가진 PC가 저장소에 없을 때만 지운다 (다른 PC가 이어가는 중이면 그대로 둔다. 지운 바통은 아무도 막지 않는다).
// 반환: { machine, sessionId, title, files, batonRemoved, thisMachine }
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {{ machine: string, sessionId?: string }} target sessionId 는 checkName 이 확인한다
 */
export async function deleteSession(cfg, { machine, sessionId }) {
  checkName(machine, "machine");
  checkName(sessionId, "session");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  const r = await deleting(cfg, machine, async () => {
    const { root, keyId } = await keyContext(cfg, store);
    const idx = await readIndexFile(cfg, store, root, machine);
    const meta = hasOwn(idx.index.sessions, sessionId) ? idx.index.sessions[sessionId] : null;
    if (!meta) throw coded("SESSION_NOT_FOUND", "err.sessionNotInStore", { machine, sessionId });
    const tomb = await readTomb(cfg, store, root);
    const files = await store.listAll(at(root, `machines/${machine}/sessions/${sessionId}`));
    const holder = (await readBaton(cfg, store, root, sessionId))?.holder ?? null;
    const machines = holder && holder !== machine ? await store.list(at(root, "machines")) : [];
    const batonRemoved = !holder || holder === machine || !machines.includes(holder);

    delete idx.index.sessions[sessionId];
    (tomb.t.sessions[machine] ??= Object.create(null))[sessionId] = new Date().toISOString();
    const sealed = sealFile(cfg, Buffer.from(JSON.stringify(idx.index)));
    const tombW = tombOp(cfg, root, tomb.t);
    const guard = fileGuard(store, [
      { name: idx.name, allowed: [idx.raw, sealed] },
      { name: tomb.name, allowed: [tomb.raw, tombW.buf] },
    ]);
    const batch = store.batch({
      message: COMMIT_MESSAGE,
      beforeCommit: async () => {
        await assertSameKey(store, root, keyId);
        await guard();
      },
    });
    for (const f of files) batch.remove(f, { known: true });
    if (batonRemoved) for (const p of batonRemoves(root, sessionId)) batch.remove(p);
    await batch.put(tombW.path, tombW.buf, "deleted");
    await batch.put(idx.name, sealed, "index");
    await batch.commit();
    return { machine, sessionId, title: shownTitle(meta), files: files.length, batonRemoved };
  });
  // 이 PC의 세션이면 이 PC의 올리기 상태도 치운다 (진행 상황, 대기열, 알림 표시). 대화 기록 파일은 그대로 둔다.
  const thisMachine = machine === cfg.machine;
  if (thisMachine) markSessionGone(stateKey(cfg, store, sessionId), sessionId, { fromHere: true });
  return { ...r, thisMachine };
}

// PC 하나의 기록을 모두 지운다: machines/<PC>/ 아래 전부와, 그 PC가 가진 바통 모두. 저장소에 없는 이름이면 거부한다.
// 이 PC 자신도 지울 수 있다 (그 뒤로는 다시 연결하기 전까지 아무것도 올리지 않는다).
// 반환: { machine, files, batons, sessions, thisMachine }
export async function deleteMachine(cfg, { machine }) {
  checkName(machine, "machine");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  const r = await deleting(cfg, machine, async () => {
    const { root, keyId } = await keyContext(cfg, store);
    const names = await store.list(at(root, "machines"));
    if (!names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names });
    const files = await store.listAll(at(root, `machines/${machine}`));
    // 인덱스는 다른 키로 올라가 읽지 못할 수도 있다. 그래도 지운다 (세션 수만 모른다). 그대로인지는 저장소의 바이트로 견준다.
    const idxName = encName(cfg, indexKey(root, machine));
    const idxRaw = await store.read(idxName);
    let sessions = null;
    try {
      sessions = Object.keys((await readIndex(cfg, store, root, machine)).sessions).length;
    } catch {
      /* 읽지 못하는 인덱스 */
    }
    // 그 PC가 가진 바통: 바통을 모두 읽어 본다 (바통만 가져간(take) 세션은 그 PC의 인덱스에 없을 수 있다)
    const ids = new Set();
    for (const f of await store.listAll(at(root, "batons"))) {
      const m = f.slice(at(root, "batons/").length).match(/^(.+)\.json(\.enc)?$/);
      if (m && isName(m[1])) ids.add(m[1]);
    }
    const held = (
      await mapPool([...ids], 6, async (id) => ((await readBaton(cfg, store, root, id).catch(() => null))?.holder === machine ? id : null))
    ).filter(Boolean);

    const tomb = await readTomb(cfg, store, root);
    tomb.t.machines[machine] = new Date().toISOString();
    const tombW = tombOp(cfg, root, tomb.t);
    const guard = fileGuard(store, [
      { name: idxName, allowed: [idxRaw, null] },
      { name: tomb.name, allowed: [tomb.raw, tombW.buf] },
    ]);
    const batch = store.batch({
      message: COMMIT_MESSAGE,
      beforeCommit: async () => {
        await assertSameKey(store, root, keyId);
        await guard();
      },
    });
    for (const f of files) batch.remove(f, { known: true });
    for (const id of held) for (const p of batonRemoves(root, id)) batch.remove(p);
    await batch.put(tombW.path, tombW.buf, "deleted");
    await batch.commit();
    return { machine, files: files.length, batons: held.length, sessions };
  });
  const thisMachine = machine === cfg.machine;
  if (thisMachine) markMachineGone(store, machine, { fromHere: true });
  return { ...r, thisMachine };
}
