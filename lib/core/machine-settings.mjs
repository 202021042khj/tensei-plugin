// PC마다의 백업 설정
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import { openStore } from "../stores.mjs";
import { coded } from "../errors.mjs";
import { checkName, COMMIT_MESSAGE, isStamp, loadConfig, nextStamp, parseInterval, saveInterval, validInterval } from "./config.mjs";
import { at, sealFile } from "./format.mjs";
import { assertSameKey, decrypt, encName, keyContext, open } from "./keys.mjs";
import { fileGuard, retryChanged } from "./records.mjs";
import { followRenameIn, machineGone, readTomb } from "./tombstones.mjs";

// ---------- PC마다의 백업 설정 ----------
//
// <root>/machines/<PC>/settings.json(.enc): { v: 1, interval, updatedAt, applied }
//   interval: 그 PC가 쓸 자동 백업 간격(분, 0 = 끔). updatedAt: 그 값을 정한 시각 (ISO).
//   applied: 그 PC가 받아 쓴 설정의 updatedAt. updatedAt 과 다르면 그 PC가 아직 받아 쓰지 않았다 (pending).
// 다른 PC(대시보드)가 그 PC의 간격을 여기 적어 두면, 그 PC는 다음 실행 때(업로드 프로세스, SessionStart 훅, `tensei status`·`config`,
// 대시보드) 읽어서 자기 설정(config.json)에 쓰고 applied 를 적는다 (lib/uploader.mjs 의 syncSettings).
// 이 PC에서 직접 바꾸면(`tensei config --interval`, 대시보드) 이 PC의 설정과 함께 여기에도 적는다.
// 둘이 다르면 시각(updatedAt 과 config.json 의 intervalAt)이 더 새로운 쪽을 따른다. 시각은 늘 지난번보다 뒤로 정하므로
// (nextStamp) 같은 쪽에서 이어 바꾼 것의 순서는 PC마다 시계가 달라도 뒤집히지 않는다.
// 다른 PC의 기록과 같이 암호화하고, 키를 바꾸면(rekey) 함께 옮기며, PC를 지우면 함께 지운다 (machines/<PC>/ 아래라서).
// 저장소에 없는 PC(아직 아무것도 올리지 않았거나 지운 PC)의 설정은 만들지 않는다 (지운 PC가 목록에 되살아나지 않게).

export const settingsRel = (m) => `machines/${m}/settings.json`;

// 저장소에서 읽은 설정을 확인한다. 형식이 틀리면 null (읽지 못한 것으로 본다).
export function cleanSettings(o) {
  if (!o || typeof o !== "object" || !validInterval(o.interval) || !isStamp(o.updatedAt)) return null;
  return { v: 1, interval: o.interval, updatedAt: o.updatedAt, applied: isStamp(o.applied) ? o.applied : null };
}

// 반환: { s, name, raw } — s: 확인한 설정 (없거나 읽지 못하면 null), raw: 저장소에 있는 그대로 (없으면 null)
// 키가 있으면 암호문만 읽는다 (getFileNamed 와 같은 까닭). 풀리지 않거나 형식이 틀린 파일은 없는 것처럼 다룬다 (bad: true).
export async function readSettings(cfg, store, root, machine) {
  const name = encName(cfg, at(root, settingsRel(machine)));
  const raw = await store.read(name);
  if (!raw) return { s: null, name, raw: null };
  let s = null;
  try {
    s = cleanSettings(JSON.parse((cfg.key ? decrypt(raw, cfg.key) : raw).toString("utf8")));
  } catch {
    /* 아래에서 bad */
  }
  return { s, name, raw, ...(s ? {} : { bad: true }) };
}

// 설정 하나를 커밋 하나로 쓴다. 커밋 직전마다 키 표식, 읽은 설정 파일, 삭제 기록이 그대로인지 확인한다
// (그 사이 다른 PC가 같은 설정을 바꿨으면 STORE_CHANGED → 부른 쪽이 처음부터 다시, 그 PC가 지워졌으면 쓰지 않는다).
async function writeSettings(cfg, store, root, keyId, machine, cur, next) {
  const tomb = await readTomb(cfg, store, root);
  if (machineGone(tomb.t, machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: [] });
  const buf = sealFile(cfg, Buffer.from(JSON.stringify(next)));
  const guard = fileGuard(store, [
    { name: cur.name, allowed: [cur.raw, buf] },
    { name: tomb.name, allowed: [tomb.raw] },
  ]);
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    beforeCommit: async () => {
      await assertSameKey(store, root, keyId);
      await guard();
    },
  });
  await batch.put(cur.name, buf, "settings");
  await batch.commit();
}

// 대시보드에 보이는 모양: { machine, interval, pending, updatedAt }
const settingsView = (machine, s) => ({ machine, interval: s?.interval ?? null, pending: !!s && s.applied !== s.updatedAt, updatedAt: s?.updatedAt ?? null });

async function machineNames(store, root, machine) {
  const names = await store.list(at(root, "machines"));
  if (!names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names });
  return names;
}

// GET /api/machine-settings. 이 PC는 이 PC의 설정 (pending false), 다른 PC는 저장소에 적힌 그 PC의 설정.
// 다른 PC의 설정이 저장소에 없거나 읽지 못하면 interval·updatedAt 은 null.
export async function getMachineSettings(cfg, machine) {
  checkName(machine, "machine");
  if (machine === cfg.machine) return { machine, interval: cfg.interval, pending: false, updatedAt: cfg.intervalAt ?? null };
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const { store, root } = await open(cfg);
  await machineNames(store, root, machine);
  return settingsView(machine, (await readSettings(cfg, store, root, machine)).s);
}

// 다른 PC의 간격을 저장소에 적는다 (그 PC가 다음 실행 때 받아 쓴다). 이 PC는 uploader.setIntervalMinutes 로 한다.
// 이미 같은 간격을 적어 두었으면 커밋하지 않는다. 반환: getMachineSettings 와 같은 모양
export async function setMachineSettings(cfg, { machine, interval }) {
  checkName(machine, "machine");
  const iv = parseInterval(interval);
  if (machine === cfg.machine) throw coded("BAD_REQUEST", "ui.badRequest");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  return retryChanged(async () => {
    const { root, keyId } = await keyContext(cfg, store);
    await machineNames(store, root, machine);
    const cur = await readSettings(cfg, store, root, machine);
    if (cur.s?.interval === iv) return settingsView(machine, cur.s);
    const next = { v: 1, interval: iv, updatedAt: nextStamp(cur.s?.updatedAt ?? null), applied: null };
    await writeSettings(cfg, store, root, keyId, machine, cur, next);
    return settingsView(machine, next);
  });
}

// 저장소에 적힌 이 PC의 설정과 이 PC의 설정(config.json)을 맞춘다.
//   - 저장소 쪽이 더 새로우면 (다른 PC가 대시보드에서 바꿈) 이 PC의 간격을 그 값으로 바꾸고, 받아 썼다고(applied) 적는다.
//   - 이 PC 쪽이 더 새로우면 (직접 바꿨는데 저장소에 적지 못했던 경우 등) 저장소에 적는다.
//     이 PC에서 한 번도 간격을 정하지 않았으면(intervalAt 없음) 적지 않는다 (기본값만으로 커밋을 만들지 않게).
//   - localWins: 이 PC에서 방금 직접 바꿨다. 저장소에 그보다 새 값이 있어도 이 PC의 값을 그보다 뒤의 시각으로 적는다.
// 이 PC가 저장소에 없거나(아직 아무것도 올리지 않음) 지워졌으면 아무것도 쓰지 않는다.
// 반환: { action: "none" | "applied" | "recorded" | "skipped", interval, previous? }
export async function syncOwnSettings(cfg, { localWins = false } = {}) {
  if (!cfg.backend) return { action: "skipped", interval: cfg.interval };
  checkName(cfg.machine, "machine");
  const store = openStore(cfg);
  return retryChanged(async () => {
    const { root, keyId } = await keyContext(cfg, store);
    // 다른 PC가 이 PC의 이름을 바꿨으면 먼저 받아 쓴다 (업로드 프로세스·SessionStart 훅·`tensei status` 가 여기를 거친다).
    // 설정 파일도 이름과 함께 옮겨졌으므로 아래는 새 이름으로 한다.
    await followRenameIn(cfg, store, root);
    const machine = cfg.machine;
    const { t: tomb } = await readTomb(cfg, store, root);
    if (machineGone(tomb, machine)) return { action: "skipped", interval: cfg.interval };
    const cur = await readSettings(cfg, store, root, machine);
    const local = loadConfig();
    const s = cur.s;
    const storeNewer = !!s && (!local.intervalAt || s.updatedAt > local.intervalAt || (s.updatedAt === local.intervalAt && s.interval !== local.interval));
    if (storeNewer && !localWins) {
      const previous = local.interval;
      saveInterval(s.interval, s.updatedAt);
      if (s.applied !== s.updatedAt) await writeSettings(cfg, store, root, keyId, machine, cur, { ...s, applied: s.updatedAt });
      return { action: "applied", interval: s.interval, previous };
    }
    if (s && !localWins && s.updatedAt === local.intervalAt) {
      // 같은 설정이다. 받아 쓴 표시만 남아 있지 않으면 적는다.
      if (s.applied !== s.updatedAt) await writeSettings(cfg, store, root, keyId, machine, cur, { ...s, applied: s.updatedAt });
      return { action: "none", interval: local.interval };
    }
    if (!local.intervalAt) return { action: "none", interval: local.interval };
    if (!cur.raw && !(await store.list(at(root, "machines"))).includes(machine)) return { action: "none", interval: local.interval };
    let stamp = local.intervalAt;
    // 직접 바꾼 값이 저장소의 값보다 뒤가 되게 (그 사이 다른 PC가 적어 둔 값이 있어도 방금 바꾼 것을 따른다)
    if (s && s.updatedAt >= stamp) {
      stamp = nextStamp(s.updatedAt);
      saveInterval(local.interval, stamp);
    }
    if (s && s.interval === local.interval && s.updatedAt === stamp && s.applied === stamp) return { action: "none", interval: local.interval };
    await writeSettings(cfg, store, root, keyId, machine, cur, { v: 1, interval: local.interval, updatedAt: stamp, applied: stamp });
    return { action: "recorded", interval: local.interval };
  });
}
