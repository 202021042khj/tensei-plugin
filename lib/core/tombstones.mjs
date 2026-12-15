// 지운 세션·PC 기록과 이름을 바꾼 PC 기록
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore } from "../stores.mjs";
import { log } from "../local.mjs";
import { configPath, queueDir } from "../env.mjs";
import { coded, withMsg } from "../errors.mjs";
import { t as tx } from "../i18n.mjs";
import { cleanConfigFile, COMMIT_MESSAGE, isName, loadConfig, readConfigFile } from "./config.mjs";
import { at, sealFile } from "./format.mjs";
import { encName, getFileNamed, keyContext } from "./keys.mjs";
import { fileGuard, hasOwn } from "./records.mjs";
import { loadState, progressFile, stateKey, updateProgress, updateState } from "./state.mjs";

// ---------- 삭제 기록 ----------
//
// <root>/deleted.json(.enc): { v: 1, sessions: { <PC>: { <세션 ID>: <지운 시각> } }, machines: { <PC>: <지운 시각> } }
// 저장소에서 세션이나 PC를 지우면(`tensei delete`, 대시보드) 여기에 적는다. 그 PC의 자동 백업(훅·백그라운드 업로드)은 올리기 전에
// 이 파일을 읽어, 지운 세션은 다시 올리지 않고 지운 PC는 아무것도 올리지 않는다 (다른 PC에서 지웠어도 몰래 되살아나지 않게).
//   - 지운 세션을 일부러 다시 올리면(`tensei upload <ID>`, /tensei:upload, 대시보드의 '지금 올리기', 이어받기) 그 항목을 지우고 처음부터 다 올린다.
//   - 지운 PC는 그 PC에서 다시 연결하면(`tensei join --machine <이름>`) 그 항목을 지운다.
// 암호화하는 저장소에서는 이 파일도 암호화하므로 PC 이름·세션 ID 가 평문으로 남지 않는다. 키를 바꾸면(rekey) 함께 옮긴다.
// 오래 쌓이지 않게 세션 항목은 오래된 것부터 TOMB_MAX 개까지만 남긴다.

export const TOMB_REL = "deleted.json";

const TOMB_MAX = 2000;

// 저장소에서 읽은 삭제 기록을 정리한다. 이름은 isName 으로 거르고(__proto__ 등 막음), 맵은 프로토타입 없는 객체로 만든다
// (암호화하지 않는 폴더에서는 동기화 폴더를 보는 누구나 이 파일을 바꿀 수 있다. Object.prototype 을 건드리지 못하게 두 겹으로 막는다).
export function cleanTomb(o) {
  const t = { v: 1, sessions: Object.create(null), machines: Object.create(null) };
  for (const [m, ids] of Object.entries(o?.sessions ?? {})) {
    if (!isName(m) || !ids || typeof ids !== "object") continue;
    for (const [id, when] of Object.entries(ids)) if (isName(id) && typeof when === "string") (t.sessions[m] ??= Object.create(null))[id] = when;
  }
  for (const [m, when] of Object.entries(o?.machines ?? {})) if (isName(m) && typeof when === "string") t.machines[m] = when;
  return t;
}

// 반환: { t, name, raw } (raw 는 저장소의 그대로, 없으면 null)
export async function readTomb(cfg, store, root) {
  const f = await getFileNamed(cfg, store, at(root, TOMB_REL));
  let o = null;
  if (f) {
    try {
      o = JSON.parse(f.buf.toString("utf8"));
    } catch {
      throw coded("TOMB_UNREADABLE", "err.tombUnreadable", undefined, { file: TOMB_REL });
    }
  }
  return { t: cleanTomb(o), name: f?.name ?? encName(cfg, at(root, TOMB_REL)), raw: f?.raw ?? null };
}

export const sessionGone = (t, m, id) => hasOwn(t.sessions[m], id);

export const machineGone = (t, m) => hasOwn(t.machines, m);

// 삭제 기록을 쓰는 파일 하나 (다른 쓰기와 같은 커밋에 넣는다)
export function tombOp(cfg, root, t) {
  const all = Object.entries(t.sessions).flatMap(([m, ids]) => Object.entries(ids).map(([id, when]) => [m, id, when]));
  if (all.length > TOMB_MAX) {
    all.sort((a, b) => a[2].localeCompare(b[2]));
    for (const [m, id] of all.slice(0, all.length - TOMB_MAX)) {
      delete t.sessions[m][id];
      if (!Object.keys(t.sessions[m]).length) delete t.sessions[m];
    }
  }
  return { path: encName(cfg, at(root, TOMB_REL)), buf: sealFile(cfg, Buffer.from(JSON.stringify(t))) };
}

// ---------- 이름을 바꾼 PC ----------
//
// <root>/renamed.json(.enc): { v: 1, machines: { <예전 이름>: { to: <새 이름>, at: <바꾼 시각> } } }
// 대시보드에서 PC 이름을 바꾸면(아래 'PC 이름 바꾸기') 여기에 적는다. 그 PC는 다음 실행 때(업로드 프로세스, 훅, `tensei status`, 대시보드)
// 이 기록을 보고 자기 컴퓨터 이름(config.json 의 machine)을 새 이름으로 바꾼 뒤 새 이름 아래로 올린다 (followRenameIn).
// 예전 이름으로는 다시 올리지 않는다: 올리기는 커밋 직전까지 이 기록을 확인하고, 바뀌었으면 MACHINE_RENAMED 로 멈춘 뒤 새 이름으로 다시 한다.
// 기록은 지우지 않는다 (그 PC가 오래 꺼져 있다 켜져도 알아보게). 그래서 예전 이름은 다른 PC의 새 이름으로 쓸 수 없다
//   (같은 PC를 원래 이름으로 되돌리는 것은 된다). 그 이름으로 직접 다시 연결하면(`tensei join --machine <예전 이름>`) 기록에서 뺀다.
// 잇달아 바꾸면(A→B, 다시 B→C) 모두 마지막 이름을 가리키게 고친다 (A→C, B→C). 되돌리면(B→A) A 항목은 빠진다.
// 삭제 기록과 같이 암호화하므로 PC 이름이 평문으로 남지 않는다. 키를 바꾸면(rekey) 함께 옮긴다.

export const RENAMES_REL = "renamed.json";

// 저장소에서 읽은 이름 기록을 정리한다 (cleanTomb 과 같은 까닭으로 이름을 거르고 프로토타입 없는 객체로).
export function cleanRenames(o) {
  const r = { v: 1, machines: Object.create(null) };
  for (const [m, e] of Object.entries(o?.machines ?? {})) {
    if (isName(m) && e && typeof e === "object" && isName(e.to) && e.to !== m && typeof e.at === "string") r.machines[m] = { to: e.to, at: e.at };
  }
  return r;
}

// 반환: { r, name, raw } (raw 는 저장소의 그대로, 없으면 null)
export async function readRenames(cfg, store, root) {
  const f = await getFileNamed(cfg, store, at(root, RENAMES_REL));
  let o = null;
  if (f) {
    try {
      o = JSON.parse(f.buf.toString("utf8"));
    } catch {
      throw coded("RENAMES_UNREADABLE", "err.renamesUnreadable", undefined, { file: RENAMES_REL });
    }
  }
  return { r: cleanRenames(o), name: f?.name ?? encName(cfg, at(root, RENAMES_REL)), raw: f?.raw ?? null };
}

// 이 이름이 바뀌었으면 마지막 이름, 아니면 null. 기록이 고리를 이루면(정상이면 생기지 않는다) null.
export function renamedTo(r, m) {
  const seen = new Set([m]);
  let cur = m;
  while (hasOwn(r.machines, cur)) {
    cur = r.machines[cur].to;
    if (seen.has(cur)) return null;
    seen.add(cur);
  }
  return cur === m ? null : cur;
}

export function renamesOp(cfg, root, r) {
  return { path: encName(cfg, at(root, RENAMES_REL)), buf: sealFile(cfg, Buffer.from(JSON.stringify(r))) };
}

// 올리는 사이(또는 올리기 전에) 이 PC의 이름이 저장소에서 바뀐 것을 알았다. 부른 쪽이 새 이름을 받아 쓰고 다시 한다.
export class MachineRenamedError extends Error {
  constructor(machine, to) {
    super();
    withMsg(this, "help.machineRenamed", { machine, to });
    this.code = "MACHINE_RENAMED";
    this.params = { machine, to };
  }
}

// 지운 세션·PC 안내 (지금 언어로). 결과에는 msg 로 열쇠를 함께 남겨, 다른 언어로 다시 만들 수 있게 한다.
export const sessionDeletedHelp = () => tx("help.sessionDeleted");

export const machineDeletedHelp = (m) => tx("help.machineDeleted", { machine: m });

export class MachineDeletedError extends Error {
  constructor(machine) {
    super();
    withMsg(this, "help.machineDeleted", { machine });
    this.code = "MACHINE_DELETED";
    this.params = { machine };
  }
}

// ---------- 지운 것의 로컬 표시 ----------
//
// state.json 에 적어, 훅이 네트워크 없이 알아보게 한다 (지운 세션의 다음 턴마다 저장소를 읽지 않게).
//   세션: state[세션 키] = { deleted: true, at }   — 다 올린 기록(hashes)도 함께 없어진다 (저장소에 조각이 없으므로).
//   PC:   state["gone:<저장소 종류>:<저장소 이름>:<PC>"] = 지운 시각
// 진행 상황(uploads/), 알림 표시, 대기열의 그 세션도 치운다.

const goneKey = (store, machine) => `gone:${store.kind}:${store.label}:${machine}`;

// 이 PC에서 그 세션을 자동 백업하지 않을 까닭: "machine" (이 PC를 지움) | "session" (이 세션을 지움) | null
export function localGone(cfg, sessionId) {
  const store = openStore(cfg);
  const s = loadState();
  if (s[goneKey(store, cfg.machine)]) return "machine";
  return sessionId && s[stateKey(cfg, store, sessionId)]?.deleted ? "session" : null;
}

// 세션 하나의 로컬 파일 (진행 상황, 알림 표시). keepNotice: 마지막 결과(.seen 등 알림 표시)는 남긴다.
function forgetLocalFiles(sk, { keepNotice = false } = {}) {
  const base = progressFile(sk).replace(/\.json$/, "");
  for (const ext of keepNotice ? [] : [".seen", ".hint", ".running", ".gone"]) fs.rmSync(base + ext, { force: true });
  if (keepNotice) {
    updateProgress(sk, (p) => {
      p.landed = {};
      p.running = null;
      delete p.reviveOf;
    });
  } else fs.rmSync(base + ".json", { force: true });
}

function forgetQueued(sessionId) {
  let names = [];
  try {
    names = fs.readdirSync(queueDir());
  } catch {
    return;
  }
  for (const f of names) if (sessionId === undefined || f === `${sessionId}.json` || f.startsWith(`${sessionId}.json.taken-`)) fs.rmSync(path.join(queueDir(), f), { force: true });
}

// 세션이 지워졌다고 적는다. fromHere: 이 PC에서 지웠다 (알림 표시·대기열까지 치운다).
export function markSessionGone(sk, sessionId, { fromHere = false } = {}) {
  updateState((s) => {
    s[sk] = { deleted: true, at: new Date().toISOString() };
  });
  forgetLocalFiles(sk, { keepNotice: !fromHere });
  if (fromHere) forgetQueued(sessionId);
}

// 이 PC가 지워졌다고 적는다. 이 저장소에 올린 세션의 기록(hashes)과 진행 상황을 모두 지운다 (저장소에 더는 없다).
export function markMachineGone(store, machine, { fromHere = false } = {}) {
  const prefix = `${store.kind}:${store.label}:${machine}:`;
  const keys = Object.keys(loadState()).filter((k) => k.startsWith(prefix));
  updateState((s) => {
    for (const k of keys) delete s[k];
    s[goneKey(store, machine)] = new Date().toISOString();
  });
  for (const k of keys) forgetLocalFiles(k, { keepNotice: !fromHere });
  if (fromHere) forgetQueued();
}

// 다시 연결했을 때: 지운 표시와, 그 PC가 예전에 올린 기록(hashes)을 지운다 (다음 백업은 처음부터 다 올린다).
export function clearMachineGone(store, machine, { resetUploads }) {
  const prefix = `${store.kind}:${store.label}:${machine}:`;
  const keys = resetUploads ? Object.keys(loadState()).filter((k) => k.startsWith(prefix)) : [];
  updateState((s) => {
    delete s[goneKey(store, machine)];
    for (const k of keys) delete s[k];
  });
  for (const k of keys) forgetLocalFiles(k);
}

// ---------- 이름이 바뀐 PC가 새 이름을 받아 쓰기 ----------

// 저장소에 이 PC(cfg.machine)의 이름을 바꾼 기록이 있으면 받아 쓴다 (위 '이름을 바꾼 PC'). 반환: { from, to } 또는 null
//   1. 예전 이름 아래에 남은 파일을 치운다: 이름을 바꾸는 사이 이 PC가 올리던 조각(폴더·GitLab 은 조각이 바로 저장소에 닿는다).
//      이름 기록이 커밋 직전까지 그대로일 때만 (그 사이 그 이름으로 다시 연결했으면 지우지 않는다). 실패해도 넘어간다.
//   2. 이 PC의 설정과 로컬 상태를 새 이름으로 (adoptRenameLocal). cfg.machine 도 바꿔, 부른 쪽의 나머지 일도 새 이름으로 한다.
export async function followRenameIn(cfg, store, root) {
  const ren = await readRenames(cfg, store, root);
  const to = renamedTo(ren.r, cfg.machine);
  if (!to) return null;
  const from = cfg.machine;
  await sweepRenamed(store, root, from, ren).catch(() => {});
  adoptRenameLocal(cfg, store, from, to);
  try {
    log(tx("log.machineRenamed", { from, to }));
  } catch {
    /* 기록을 못 해도 넘어간다 */
  }
  return { from, to };
}

// 대시보드·CLI 가 쓰는 줄임 (저장소를 열어 followRenameIn). 설정 전이거나 키가 바뀌었으면 아무것도 하지 않는다.
export async function followRename(cfg) {
  if (!cfg.backend) return null;
  const store = openStore(cfg);
  const { root } = await keyContext(cfg, store);
  return followRenameIn(cfg, store, root);
}

async function sweepRenamed(store, root, from, ren) {
  const files = await store.listAll(at(root, `machines/${from}`));
  if (!files.length) return;
  const guard = fileGuard(store, [{ name: ren.name, allowed: [ren.raw] }]);
  const batch = store.batch({ message: COMMIT_MESSAGE, beforeCommit: guard });
  for (const f of files) batch.remove(f, { known: true });
  await batch.commit();
}

// 이 PC의 이름이 from → to 로 바뀌었다. 이 PC의 설정과 로컬 상태를 새 이름으로 옮긴다.
//   - config.json 의 machine: 그 파일이 같은 저장소를 쓰고 이름이 from 일 때만 바꾼다.
//     TENSEI_MACHINE 로 이름을 정한 경우는 파일을 바꿔도 소용없어 그대로 두고, 이 실행에서만 새 이름을 쓴다.
//   - state.json 의 세션 기록(다 올린 조각 해시, 지운 세션 표시): 조각은 내용 그대로 옮겨졌으므로 새 이름의 키로 옮긴다 (다음 백업은 바뀐 조각만).
//   - 진행 상황(uploads/)과 알림 표시는 버린다. 예전 이름 아래에 '올려 둔 조각'은 새 자리에 없을 수 있다 (다음에 그 조각부터 다시 올린다).
export function adoptRenameLocal(cfg, store, from, to) {
  const file = readConfigFile();
  // loadConfig 와 같은 규칙으로 읽은 이름과 견준다 (형식이 틀린 이름은 이 컴퓨터 이름으로 읽힌다)
  if (file && !process.env.TENSEI_MACHINE && (cleanConfigFile(file).machine || os.hostname()) === from) {
    let same = false;
    try {
      const fc = loadConfig();
      const fs2 = fc.backend ? openStore(fc) : null;
      same = !!fs2 && fs2.kind === store.kind && fs2.label === store.label;
    } catch {
      /* 설정을 읽지 못하면 바꾸지 않는다 */
    }
    if (same) fs.writeFileSync(configPath(), JSON.stringify({ ...file, machine: to }, null, 2));
  }
  const prefix = `${store.kind}:${store.label}:${from}:`;
  const keys = Object.keys(loadState()).filter((k) => k.startsWith(prefix));
  updateState((s) => {
    for (const k of keys) {
      const nk = `${store.kind}:${store.label}:${to}:${k.slice(prefix.length)}`;
      if (s[k] && !s[nk]) s[nk] = s[k];
      delete s[k];
    }
  });
  for (const k of keys) forgetLocalFiles(k);
  cfg.machine = to;
}
