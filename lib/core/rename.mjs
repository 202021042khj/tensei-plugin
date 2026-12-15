// PC 이름 바꾸기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import { openStore } from "../stores.mjs";
import { isStoreName, withLock, WORKER_LOCK } from "../local.mjs";
import { coded } from "../errors.mjs";
import { checkName, COMMIT_MESSAGE, isName } from "./config.mjs";
import { at, batonKey, mapPool, sealFile } from "./format.mjs";
import { assertSameKey, keyContext } from "./keys.mjs";
import { batonWrites, fileGuard, hasOwn, pickBaton, readIndexFile, retryChanged } from "./records.mjs";
import { INDEX_LOCK } from "./state.mjs";
import { adoptRenameLocal, machineGone, readRenames, readTomb, renamedTo, renamesOp, tombOp } from "./tombstones.mjs";

// ---------- PC 이름 바꾸기 ----------
//
// 대시보드(POST /api/rename-machine)가 쓴다. 이 PC도, 다른 PC도 바꿀 수 있다. 한 번에 (GitHub 은 트리·커밋 하나, GitLab 은 커밋 API 하나):
//   - machines/<예전 이름>/ 아래 모든 파일(대화 조각, 백업 설정, 그 밖의 파일)을 machines/<새 이름>/ 으로 내용 그대로 옮긴다.
//     조각을 다시 올리지 않는다 (GitHub 은 같은 blob, GitLab 은 move). 암호문은 경로와 묶여 있지 않아 옮겨도 그대로 풀린다.
//   - 인덱스는 세션마다 PC 이름(machine, restoredFrom)이 들어 있어 새 이름으로 고쳐 다시 암호화해 새 자리에 쓰고, 예전 것은 지운다.
//   - 그 PC를 가리키는 바통(holder, from)을 새 이름으로 고친다 (그 PC가 새 이름으로 계속 이어가게).
//   - 삭제 기록에서 그 PC의 지운 세션 항목을 새 이름으로 옮긴다 (새 이름으로 올리기 시작해도 지운 세션이 되살아나지 않게).
//   - 이름 기록(renamed.json)에 예전 이름 → 새 이름을 적는다. 다른 PC면 그 PC가 다음 실행 때 이걸 보고 자기 이름을 바꾼다 (위 '이름을 바꾼 PC').
// 이 PC의 이름이면 업로드 잠금을 잡고 하며 (올리는 중이면 끝나기를 기다린다), 끝나면 이 PC의 설정과 로컬 상태도 바로 새 이름으로 바꾼다.
// 읽은 인덱스·삭제 기록·이름 기록·고칠 바통이 커밋 직전까지 그대로인지 확인하고, 아니면 처음부터 다시 한다 (세 번까지).
//   다른 PC가 그 사이 예전 이름으로 올리던 것은, 그쪽이 커밋 직전에 인덱스·이름 기록이 바뀐 것을 알아보고 새 이름으로 다시 올린다
//   (예전 이름 아래에 이미 닿은 조각은 그 PC가 새 이름을 받아 쓸 때 치운다).
// 폴더는 커밋이 없어 차례로 한다: 새 자리에 복사 → 새 인덱스·삭제 기록·바통 → 이름 기록 → 예전 자리 지우기.
//   예전 자리를 지우기 전에 멈추면 (그 사이 바뀜 등) 새 자리에 복사한 것을 지우고 고쳐 쓴 파일을 되돌린다.
// 새 이름은 컴퓨터 이름 규칙(isStoreName)을 따라야 한다. 저장소에 있는 PC의 이름(대소문자만 달라도. 대소문자를 가리지 않는 폴더·체크아웃에서
// 두 PC가 섞이지 않게), 지운 PC의 이름, 이름을 바꾼 다른 PC의 예전 이름이면 MACHINE_EXISTS (params.reason: "exists" | "deleted" | "renamed").
// 같은 이름으로 바꾸면 아무것도 하지 않는다.
// 반환: { machine: <새 이름>, thisMachine }
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {{ machine?: string, to?: any }} [opts] to 의 형식은 checkName 이 확인한다 (테스트가 틀린 값도 넘긴다)
 */
export async function renameMachine(cfg, { machine, to } = {}) {
  checkName(machine, "machine");
  const next = typeof to === "string" ? to.trim() : to;
  if (!isStoreName(next)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalidValue", undefined, { value: typeof to === "string" ? to : String(to ?? "") });
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const thisMachine = machine === cfg.machine;
  // 이 PC의 이름을 환경 변수로 정해 쓰는 중이면 설정 파일을 바꿔도 소용이 없다 (예전 이름으로 계속 올리게 된다)
  if (thisMachine && process.env.TENSEI_MACHINE) throw coded("MACHINE_ENV", "err.machineEnv");
  const store = openStore(cfg);
  const run = () => retryChanged(() => renameMachineOnce(cfg, store, machine, next));
  if (!thisMachine) {
    await run();
    return { machine: next, thisMachine };
  }
  await withLock(
    WORKER_LOCK,
    () =>
      withLock(INDEX_LOCK, async () => {
        if ((await run()).changed) adoptRenameLocal(cfg, store, machine, next);
      }),
    { wait: 10 * 60 * 1000, busyKey: "err.renameBusy", busyCode: "BUSY" },
  );
  return { machine: next, thisMachine };
}

async function renameMachineOnce(cfg, store, machine, to) {
  const { root, keyId } = await keyContext(cfg, store);
  const names = await store.list(at(root, "machines"));
  const tomb = await readTomb(cfg, store, root);
  if (!names.includes(machine) || machineGone(tomb.t, machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names.filter((n) => !machineGone(tomb.t, n)) });
  if (to === machine) return { changed: false };
  const ren = await readRenames(cfg, store, root);
  assertNameFree(names, tomb, ren, machine, to);
  const files = await store.listAll(at(root, `machines/${machine}`));
  if ((await store.listAll(at(root, `machines/${to}`))).length) throw coded("MACHINE_EXISTS", "err.machineExists.exists", { machine: to, reason: "exists" });
  const oldDir = at(root, `machines/${machine}/`);
  const moved = (p) => at(root, `machines/${to}/`) + p.slice(oldDir.length);

  // 인덱스: 세션마다의 PC 이름을 고쳐 다시 암호화한다 (못 읽으면 여기서 멈춘다. 고치지 못한 인덱스를 옮기지 않는다)
  const idx = await readIndexFile(cfg, store, root, machine);
  const newIndex = renamedIndex(cfg, idx, machine, to, moved);
  const batonOpsAll = await renamedBatons(cfg, store, root, machine, to);
  const tombW = renamedTomb(cfg, root, tomb, machine, to);
  const renW = renameRecord(cfg, root, ren, machine, to);

  await commitRename({ store, root, keyId, files, moved, idx, newIndex, tomb, tombW, ren, renW, batonOpsAll });
  return { changed: true };
}

// 새 이름이 저장소에 있는 PC(대소문자만 달라도), 지운 PC, 이름을 바꾼 다른 PC의 예전 이름이면 MACHINE_EXISTS.
function assertNameFree(names, tomb, ren, machine, to) {
  const same = (n) => n.toLowerCase() === to.toLowerCase();
  const reason = names.some(same)
    ? "exists"
    : Object.keys(tomb.t.machines).some(same)
      ? "deleted"
      : Object.keys(ren.r.machines).some((n) => same(n) && renamedTo(ren.r, n) !== machine)
        ? "renamed"
        : null;
  if (reason) throw coded("MACHINE_EXISTS", `err.machineExists.${reason}`, { machine: to, reason });
}

// 인덱스의 세션마다 PC 이름(machine, restoredFrom)을 새 이름으로 고쳐 새 자리에 쓸 파일을 만든다. 인덱스가 없으면 null.
function renamedIndex(cfg, idx, machine, to, moved) {
  if (!idx.raw) return null;
  for (const meta of Object.values(idx.index.sessions ?? {})) {
    if (!meta || typeof meta !== "object") continue;
    if (meta.machine === machine) meta.machine = to;
    if (meta.restoredFrom === machine) meta.restoredFrom = to;
  }
  return { path: moved(idx.name), buf: sealFile(cfg, Buffer.from(JSON.stringify(idx.index))), before: null };
}

// 그 PC를 가리키는 바통. 읽은 그대로의 파일(raw)을 함께 두어 커밋 직전까지 그대로인지 견준다 (그 사이 다른 PC가 가져갔으면 다시).
// 못 읽는 바통(다른 키 등)은 건드리지 않는다. 반환: 고쳐 쓸 파일들 [{ path, buf, before }]
async function renamedBatons(cfg, store, root, machine, to) {
  const ids = new Set();
  for (const f of await store.listAll(at(root, "batons"))) {
    const m = f.slice(at(root, "batons/").length).match(/^(.+)\.json(\.enc)?$/);
    if (m && isName(m[1])) ids.add(m[1]);
  }
  const batons = (
    await mapPool([...ids].sort(), 6, async (id) => {
      const k = batonKey(root, id);
      try {
        const [encRaw, plainRaw] = await Promise.all([cfg.key ? store.read(`${k}.enc`) : null, !cfg.key || !root ? store.read(k) : null]);
        const b = pickBaton(cfg, encRaw, plainRaw)?.baton;
        if (!b || (b.holder !== machine && b.from !== machine)) return null;
        const nb = { ...b, holder: b.holder === machine ? to : b.holder, ...(b.from === machine ? { from: to } : {}) };
        const before = { [`${k}.enc`]: encRaw, [k]: plainRaw };
        return batonWrites(cfg, root, id, nb).map((o) => ({ ...o, before: before[o.path] ?? null }));
      } catch {
        return null;
      }
    })
  ).filter(Boolean);
  return batons.flat();
}

// 삭제 기록: 그 PC의 지운 세션 항목을 새 이름으로 (새 이름에 남아 있던 예전 항목은 버린다). 고칠 것이 없으면 null.
function renamedTomb(cfg, root, tomb, machine, to) {
  let tombW = null;
  const gone = tomb.t.sessions[machine];
  if (gone || hasOwn(tomb.t.sessions, to)) {
    delete tomb.t.sessions[to];
    if (gone) {
      tomb.t.sessions[to] = gone;
      delete tomb.t.sessions[machine];
    }
    tombW = { ...tombOp(cfg, root, tomb.t), before: tomb.raw };
  }
  return tombW;
}

// 이름 기록: 예전 이름 → 새 이름. 이 PC를 가리키던 예전 이름들도 새 이름으로, 새 이름 자신의 항목(되돌리기)은 뺀다.
function renameRecord(cfg, root, ren, machine, to) {
  for (const e of Object.values(ren.r.machines)) if (e.to === machine) e.to = to;
  delete ren.r.machines[to];
  ren.r.machines[machine] = { to, at: new Date().toISOString() };
  return { ...renamesOp(cfg, root, ren.r), before: ren.raw };
}

// 옮기기·고쳐 쓰기를 묶음 하나로 커밋한다. 읽은 파일이 커밋 직전까지 그대로인지 확인하고, 폴더에서 도중에 멈추면 되돌린다.
async function commitRename({ store, root, keyId, files, moved, idx, newIndex, tomb, tombW, ren, renW, batonOpsAll }) {
  let checkFailed = false;
  const guard = fileGuard(store, [
    { name: idx.name, allowed: [idx.raw] },
    ...(newIndex ? [{ name: newIndex.path, allowed: [null, newIndex.buf] }] : []),
    { name: tomb.name, allowed: [tomb.raw, ...(tombW ? [tombW.buf] : [])] },
    { name: ren.name, allowed: [ren.raw, renW.buf] },
    ...batonOpsAll.map((o) => ({ name: o.path, allowed: [o.before, o.buf] })),
  ]);
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    atomic: true,
    beforeCommit: async () => {
      try {
        await assertSameKey(store, root, keyId);
        await guard();
      } catch (e) {
        checkFailed = true;
        throw e;
      }
    },
  });
  const undo = []; // 폴더: 도중에 멈추면 되돌릴 것
  let committing = false;
  try {
    for (const f of files) {
      if (newIndex && f === idx.name) {
        batch.remove(f, { known: true });
        continue;
      }
      await batch.move(f, moved(f));
      undo.push({ path: moved(f), copy: true });
    }
    // 이름 기록은 맨 끝에 (폴더에서 그 PC가 이걸 보고 새 이름으로 올리기 시작할 때는 나머지가 모두 새 자리에 있게)
    for (const o of [...(newIndex ? [newIndex] : []), ...(tombW ? [tombW] : []), ...batonOpsAll, renW]) {
      await batch.put(o.path, o.buf, "rename");
      undo.push(o);
    }
    committing = true;
    await batch.commit();
  } catch (e) {
    if (store.kind === "folder" && (!committing || checkFailed)) await undoFolder(store, undo);
    throw e;
  }
}

// 폴더에서 PC 이름 바꾸기가 예전 자리를 지우기 전에 멈췄을 때: 새 자리에 복사한 것을 지우고, 고쳐 쓴 파일은 읽었던 그대로 되돌린다.
// 그 사이 다른 PC가 다시 바꾼 파일(이 묶음이 쓴 내용과 다른 것)은 그대로 둔다. 실패해도 넘어간다.
async function undoFolder(store, undo) {
  for (const u of undo.reverse()) {
    try {
      if (u.copy) {
        await store.remove(u.path);
        continue;
      }
      const cur = await store.read(u.path);
      if (!cur || !cur.equals(u.buf)) continue;
      if (u.before) await store.write(u.path, u.before);
      else await store.remove(u.path);
    } catch {
      /* 되돌리지 못한 것은 남는다 */
    }
  }
}
