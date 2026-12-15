// 키 교체
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import { openStore } from "../stores.mjs";
import { lockHolder, withLock, WORKER_LOCK } from "../local.mjs";
import { coded } from "../errors.mjs";
import { keyPendingPath } from "../env.mjs";
import { checkName, COMMIT_MESSAGE, isName, newKey } from "./config.mjs";
import { at, batonKey, batonRel, indexKey, indexRel, sessionFileRels } from "./format.mjs";
import { encName, encrypt, getFileNamed, keyContext, keyOkKey, localFingerprint, newKeyId, promotePendingKey, writeMarker, writeSecret } from "./keys.mjs";
import { readSettings, settingsRel } from "./machine-settings.mjs";
import { readBaton, readIndex } from "./records.mjs";
import { linkInfo } from "./setup.mjs";
import { updateState } from "./state.mjs";
import { cleanRenames, cleanTomb, RENAMES_REL, TOMB_REL } from "./tombstones.mjs";

// 예전 위치의 파일: root "" 면 machines/ 와 batons/ 아래, 그리고 맨 위의 삭제 기록·이름 기록. 아니면 k/<예전 키 ID>/ 아래 전체.
const oldFilesOf = async (store, root) => {
  if (root) return store.listAll(root);
  const tombs = await Promise.all([TOMB_REL, `${TOMB_REL}.enc`, RENAMES_REL, `${RENAMES_REL}.enc`].map(async (p) => ((await store.read(p)) ? p : null)));
  return [...(await store.listAll("machines")), ...(await store.listAll("batons")), ...tombs.filter(Boolean)];
};

// 이 PC의 업로드 잠금을 잡고 한다. 백그라운드 업로드가 돌고 있으면 끝나기를 기다린다 (최대 10분).
// 그러지 않으면 먼저 시작한 업로드가 예전 키로, 막 비운 예전 위치에 새 대화를 올릴 수 있다.
// 키를 바꾸는 동안 훅이 띄운 업로드는 잠금을 기다렸다가, 끝난 뒤 새 키로 올린다.
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {{ onProgress?: (p: any) => void }} [opts]
 */
export async function rekey(cfg, { onProgress = () => {} } = {}) {
  if (process.env.TENSEI_KEY) throw coded("REKEY_ENV_KEY", "err.rekeyEnvKey");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  if (lockHolder(WORKER_LOCK)) onProgress({ phase: "wait-upload" });
  return withLock(WORKER_LOCK, () => rekeyLocked(cfg, { onProgress }), {
    wait: 10 * 60 * 1000,
    busyCode: "REKEY_BUSY",
    busyKey: "err.rekeyBusy",
  });
}

async function rekeyLocked(cfg, { onProgress }) {
  const store = openStore(cfg, { patient: { onWait: (ms) => onProgress({ phase: "wait", ms }) } });
  const { root: oldRoot } = await keyContext(cfg, store); // 이 PC가 예전 키를 갖고 있으면 여기서 멈춘다.

  const newK = newKey();
  const keyId = newKeyId();
  const newRoot = `k/${keyId}`;
  const ncfg = { ...cfg, key: newK };
  writeSecret(keyPendingPath(), newK);
  const rel = (p) => p.slice(at(oldRoot, "").length);

  const sources = new Set(); // 예전 위치에서 옮긴 파일 (나머지는 정리할 때 '옮기지 않은 파일'로 알린다)
  const missing = []; // 인덱스에는 있는데 저장소에 없는 조각
  const staged = []; // 새 위치에 쓴 파일 (중단하면 지운다)
  let copied = 0;
  // 새 위치에 쓰는 것은 모두 묶음 하나로: GitHub 은 blob 을 만들어 가다가 마지막에 커밋 하나,
  // GitLab 은 4MB 쯤마다 커밋 하나, 폴더는 바로 쓴다. 파일 내용을 메모리에 모두 들고 있지 않는다.
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    onLanded: () => {
      copied++;
      if (copied % 10 === 0) onProgress({ phase: "copy", done: copied });
    },
  });
  // 조각은 형식 그대로 옮긴다 (압축된 조각은 압축된 채로 새 키로 다시 암호화).
  const put = async (r, buf) => {
    const p = encName(ncfg, at(newRoot, r));
    staged.push(p);
    await batch.put(p, encrypt(buf, newK));
  };

  const machines = [];
  try {
    await copyToNewRoot({ cfg, store, oldRoot, rel, sources, missing, machines, put });
    await batch.commit();
    onProgress({ phase: "copy", done: copied });
    for (const m of machines) await readIndex(ncfg, store, newRoot, m);
  } catch (e) {
    // 표식은 아직 그대로다. 새 위치에 써 둔 것만 치운다 (실패해도 아무도 읽지 않는 파일이라 괜찮다).
    // GitHub 은 커밋 전이면 저장소에 아무것도 바뀌지 않았다. 있는 것만 지운다.
    await batch.flush().catch(() => {});
    await store.writeBatch(staged.map((p) => ({ path: p, remove: true })), COMMIT_MESSAGE).catch(() => {});
    fs.rmSync(keyPendingPath(), { force: true });
    throw coded("REKEY_FAILED", "err.rekeyFailed", { cause: e.message, causeCode: e.code ?? null, causeParams: e.params ?? null });
  }

  await switchToNewKey(store, newK, keyId, newRoot);

  const { old, leftover } = await clearOldRoot(store, oldRoot, onProgress);
  const left = new Set(leftover);
  const removed = old.filter((p) => !left.has(p));
  return {
    keyId,
    machines,
    files: copied,
    removed: removed.length,
    // 옮기지 않고 지운 파일 (동기화 충돌 사본, 인덱스에 없는 조각, tensei 형식이 아닌 이름 등)
    extra: removed.filter((p) => !sources.has(p)),
    // 지우지 못하고 예전 위치에 남은 파일 (예전 키로 암호화됐거나, 암호화 없이 쓰던 폴더라면 평문)
    leftover,
    missing,
    wasEncrypted: !!cfg.key,
    ...linkInfo(ncfg),
  };
}

// 옮기기: 예전 위치의 PC 인덱스·세션 조각, PC 설정, 바통, 삭제 기록·이름 기록을 차례로 새 위치에 쓴다 (커밋은 부른 쪽이).
// ctx: { cfg, store, oldRoot, rel, sources, missing, machines, put }. 옮긴 PC 이름은 ctx.machines 에 더한다.
async function copyToNewRoot(ctx) {
  const { machineNames, batonIds } = await oldNamesOf(ctx);
  await copyMachines(ctx, machineNames);
  await copySettings(ctx, machineNames);
  await copyBatons(ctx, batonIds);
  await copyRecords(ctx);
}

// 예전 위치의 파일 목록에서 PC 이름과 바통의 세션 ID 를 모은다.
async function oldNamesOf({ store, oldRoot, rel }) {
  const machineNames = new Set(), batonIds = new Set();
  for (const f of await oldFilesOf(store, oldRoot)) {
    const [top, name] = rel(f).split("/");
    if (top === "machines" && isName(name)) machineNames.add(name);
    if (top !== "batons") continue;
    const m = name.match(/^(.+)\.json(\.enc)?$/);
    if (m && isName(m[1])) batonIds.add(m[1]);
  }
  return { machineNames, batonIds };
}

// PC마다 인덱스에 적힌 세션 조각을 옮기고, 인덱스를 옮긴다.
async function copyMachines({ cfg, store, oldRoot, sources, missing, machines, put }, machineNames) {
  for (const m of [...machineNames].sort()) {
    const idx = await getFileNamed(cfg, store, indexKey(oldRoot, m)); // 못 풀면 오류 → 전체 중단
    if (!idx) continue; // 인덱스 없는 폴더 (충돌 사본만 남은 경우 등)
    sources.add(idx.name);
    const index = JSON.parse(idx.buf.toString("utf8"));
    for (const s of Object.values(index.sessions)) {
      checkName(s.sessionId, "session");
      for (const r of sessionFileRels(m, s)) {
        const p = await getFileNamed(cfg, store, at(oldRoot, r));
        if (!p) {
          missing.push(at(oldRoot, r));
          continue;
        }
        sources.add(p.name);
        await put(r, p.buf);
      }
    }
    await put(indexRel(m), idx.buf);
    machines.push(m);
  }
}

// PC마다의 백업 설정도 옮긴다. 읽지 못하는 설정은 옮기지 않는다 (그 PC가 다음 실행 때 자기 설정을 다시 적는다).
async function copySettings({ cfg, store, oldRoot, sources, put }, machineNames) {
  for (const m of [...machineNames].sort()) {
    const st = await readSettings(cfg, store, oldRoot, m);
    if (!st.s) continue;
    sources.add(st.name);
    await put(settingsRel(m), Buffer.from(JSON.stringify(st.s)));
  }
}

// 바통을 옮긴다 (평문·암호문 이름 둘 다 옮긴 파일로 친다).
async function copyBatons({ cfg, store, oldRoot, sources, put }, batonIds) {
  for (const id of [...batonIds].sort()) {
    sources.add(batonKey(oldRoot, id)).add(`${batonKey(oldRoot, id)}.enc`);
    const b = await readBaton(cfg, store, oldRoot, id);
    if (b) await put(batonRel(id), Buffer.from(JSON.stringify(b, null, 2)));
  }
}

// 삭제 기록·이름 기록을 옮긴다.
async function copyRecords({ cfg, store, oldRoot, sources, put }) {
  // 삭제 기록도 옮긴다 (지운 세션·PC가 키를 바꾼 뒤에 되살아나지 않게). 못 읽으면 전체 중단.
  const tomb = await getFileNamed(cfg, store, at(oldRoot, TOMB_REL));
  if (tomb) {
    sources.add(tomb.name);
    await put(TOMB_REL, Buffer.from(JSON.stringify(cleanTomb(JSON.parse(tomb.buf.toString("utf8"))))));
  }
  // 이름을 바꾼 PC 기록도 옮긴다 (아직 새 이름을 받아 쓰지 않은 PC가 키를 바꾼 뒤에도 알아보게). 못 읽으면 전체 중단.
  const renamed = await getFileNamed(cfg, store, at(oldRoot, RENAMES_REL));
  if (renamed) {
    sources.add(renamed.name);
    await put(RENAMES_REL, Buffer.from(JSON.stringify(cleanRenames(JSON.parse(renamed.buf.toString("utf8"))))));
  }
}

// 새 키로 바꾸기: 표식을 쓰고, 이 PC의 키를 새 키로 올리고, 확인한 키를 로컬 상태에 적는다.
async function switchToNewKey(store, newK, keyId, newRoot) {
  await writeMarker(store, newK, keyId, newRoot);
  promotePendingKey(newK);
  updateState((s) => {
    s[keyOkKey(store)] = `${keyId}:${localFingerprint(newK)}`;
  });
}

// 예전 위치 비우기. 목록을 다시 읽어, 옮기는 동안 늦게 올라온 파일도 함께 지운다.
// 반환: { old(지우려던 파일), leftover(지우지 못하고 남은 파일) }
async function clearOldRoot(store, oldRoot, onProgress) {
  onProgress({ phase: "cleanup" });
  let old = [], leftover = [];
  try {
    old = await oldFilesOf(store, oldRoot);
    await store.writeBatch(old.map((p) => ({ path: p, remove: true, known: true })), COMMIT_MESSAGE);
  } catch {
    leftover = await oldFilesOf(store, oldRoot).catch(() => old);
  }
  return { old, leftover };
}
