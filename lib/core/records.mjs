// 인덱스·바통 같은 저장소 기록 읽고 쓰기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import os from "node:os";
import { sleep } from "../local.mjs";
import { withMsg } from "../errors.mjs";
import { COMMIT_MESSAGE } from "./config.mjs";
import { batonKey, indexKey, sealFile } from "./format.mjs";
import { decrypt, encName, encrypt, getFileNamed, open } from "./keys.mjs";

// ---------- 인덱스 ----------

export async function readIndex(cfg, store, root, machine) {
  return (await readIndexFile(cfg, store, root, machine)).index;
}

// 반환: { index, name, raw }. raw 는 저장소에 있는 그대로의 바이트 (없으면 null).
// 인덱스를 고쳐 쓰는 쪽은 이걸 읽어 두고, 커밋 직전에 그대로인지 견준다 (아래 fileGuard).
export async function readIndexFile(cfg, store, root, machine) {
  const f = await getFileNamed(cfg, store, indexKey(root, machine));
  return { index: f ? JSON.parse(f.buf.toString("utf8")) : { sessions: {} }, name: f?.name ?? encName(cfg, indexKey(root, machine)), raw: f?.raw ?? null };
}

// ---------- PC의 운영체제·홈 폴더 ----------
// <root>/machines/<PC>/index.json(.enc) 의 device: { platform, home }. 업로드가 인덱스를 쓸 때 함께 적는다 (없거나 바뀌었을 때만 고친다).
export const thisDevice = () => ({ platform: process.platform, home: os.homedir() });

export const sameDevice = (a, b) => !!a && a.platform === b.platform && a.home === b.home;

// 저장소에서 읽은 device 를 확인한다. 예전 PC(기록 없음)나 형식이 틀린 값은 null.
export function cleanDevice(d) {
  const str = (v) => (typeof v === "string" && v && v.length <= 4096 ? v : null);
  return { platform: str(d?.platform), home: str(d?.home) };
}

export const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

// ---------- 고쳐 쓰기 전에 읽은 파일이 그대로인지 ----------
//
// 인덱스는 보통 그 PC만 고치지만, 다른 PC가 그 PC의 세션을 지우면(아래 '지우기') 두 PC가 같은 인덱스를 고친다.
// 그래서 인덱스(와 삭제 기록)를 읽고 고쳐 쓰는 쪽은 커밋 직전마다(beforeCommit) 저장소의 그 파일이 읽은 그대로인지,
// 또는 이 묶음이 막 쓴 것인지(폴더는 쓰기가 바로 닿는다) 확인한다. 아니면 STORE_CHANGED 로 멈추고, 부른 쪽이 처음부터 다시 한다.
// GitHub 은 브랜치를 옮기는 것이 fast-forward 일 때만 되므로, 그 사이 다른 PC가 커밋했으면 다시 만들면서 이 확인을 또 한다.
// entries: [{ name, allowed: [Buffer | null, ...] }] (null 은 '없음')

export class StoreChangedError extends Error {
  constructor() {
    super();
    withMsg(this, "err.storeChanged");
    this.code = "STORE_CHANGED";
  }
}

export function fileGuard(store, entries) {
  return async () => {
    for (const { name, allowed } of entries) {
      const cur = await store.read(name);
      if (!allowed.some((a) => (a === null ? cur === null : !!cur && a.equals(cur)))) throw new StoreChangedError();
    }
  };
}

// STORE_CHANGED 면 잠깐 쉬었다가 처음부터 다시 (n 번까지)
export async function retryChanged(fn, n = 3) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e.code !== "STORE_CHANGED" || i >= n - 1) throw e;
      await sleep(200 + Math.random() * 600);
    }
  }
}

// ---------- 바통 ----------
// 암호화하는 저장소에서는 바통도 암호화한다 (batons/<id>.json.enc).
//
// 0.1 PC와 섞여 쓰는 동안(root "")의 호환:
//   0.1 은 평문 batons/<id>.json 만 읽는다. 암호화한 바통만 두면 0.1 PC는 바통이 없다고 보고 남의 세션을 계속 올린다.
//   그래서 0.2 는 평문 자리에 컴퓨터 이름 없이 "0.2 PC가 가졌다"는 자리표시(stub)를 함께 둔다.
//   0.1 PC는 그걸 남의 바통으로 보고 경고하며 올리지 않는다.
//   0.1 PC가 `tensei take` 등으로 평문 자리에 진짜 바통을 쓰면, 암호화한 바통보다 새것일 때 그쪽을 따른다.
// 키를 바꾼 뒤(root "k/...")에는 0.1 PC가 끼어들 수 없으므로 암호화한 바통만 본다.

const STUB_HOLDER = "tensei 0.2 PC (이 PC의 tensei 도 업데이트하세요)";

const isStub = (b) => b?.stub === true;

function parseBaton(buf) {
  try {
    const b = JSON.parse(buf.toString("utf8"));
    return b && typeof b === "object" && typeof b.holder === "string" ? b : null;
  } catch {
    return null; // 동기화 충돌 등으로 깨진 파일은 없는 것으로 본다
  }
}

/**
 * @param {import("../types.mjs").Config} cfg
 * @param {import("../types.mjs").Store} store
 * @param {string} root
 * @param {string} id
 * @returns {Promise<import("../types.mjs").Baton | null>}
 */
export async function readBaton(cfg, store, root, id) {
  return (await readBatonNamed(cfg, store, root, id))?.baton ?? null;
}

// 반환: { baton, plain } 또는 null
//   plain: 0.1 이 쓴 진짜 평문 바통(자리표시가 아닌 것)이 암호화하는 저장소에 남아 있다. 이 PC가 가진 바통이면 다시 써서 암호화한다.
export async function readBatonNamed(cfg, store, root, id) {
  const k = batonKey(root, id);
  if (!cfg.key) return pickBaton(cfg, null, await store.read(k));
  const [encBuf, plainBuf] = await Promise.all([store.read(`${k}.enc`), root ? null : store.read(k)]);
  return pickBaton(cfg, encBuf, plainBuf);
}

// 저장소에서 읽은 그대로의 바통 파일(암호문 encBuf, 평문 자리 plainBuf)에서 따를 바통을 고른다. 반환은 readBatonNamed 와 같다.
// 키가 없으면 평문 자리만, 키가 있으면 암호문과 (root "" 일 때) 0.1 PC의 평문 바통을 견준다.
export function pickBaton(cfg, encBuf, plainBuf) {
  if (!cfg.key) {
    const baton = plainBuf && parseBaton(plainBuf);
    return baton && !isStub(baton) ? { baton, plain: false } : null;
  }
  const enc = encBuf ? parseBaton(decrypt(encBuf, cfg.key)) : null;
  const plainB = plainBuf ? parseBaton(plainBuf) : null;
  const legacy = plainB && !isStub(plainB) ? plainB : null;
  // 둘 다 있으면 더 나중에 쓴 쪽을 따른다 (0.1 PC가 자리표시를 덮어쓰고 바통을 가져간 경우).
  if (legacy && (!enc || String(legacy.at ?? "") > String(enc.at ?? ""))) return { baton: legacy, plain: true };
  return enc ? { baton: enc, plain: !!legacy } : null;
}

/**
 * @param {import("../types.mjs").Config} cfg
 * @param {string} id
 * @returns {Promise<import("../types.mjs").Baton | null>}
 */
export async function getBaton(cfg, id) {
  const { store, root } = await open(cfg);
  return readBaton(cfg, store, root, id);
}

// 바통을 쓰는 파일들. 다른 쓰기와 같은 커밋에 넣을 수 있게 ops 로 돌려준다.
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {string} root
 * @param {string} id
 * @param {Partial<import("../types.mjs").Baton>} [extra]
 * @returns {{ baton: import("../types.mjs").Baton, ops: import("../types.mjs").StoreOp[] }}
 */
export function batonOps(cfg, root, id, extra = {}) {
  const baton = { sessionId: id, holder: cfg.machine, at: new Date().toISOString(), ...extra };
  return { baton, ops: batonWrites(cfg, root, id, baton) };
}

// 바통 하나(baton 그대로)를 쓰는 파일들.
// 암호화하는 저장소의 root "" 에서는 0.1 PC용 평문 자리표시를 함께 쓴다. 자리표시에는 컴퓨터 이름이 없다.
export function batonWrites(cfg, root, id, baton) {
  const json = (o) => Buffer.from(JSON.stringify(o, null, 2));
  const k = batonKey(root, id);
  return cfg.key && !root
    ? [
        { path: `${k}.enc`, buf: encrypt(json(baton), cfg.key) },
        { path: k, buf: json({ sessionId: id, holder: STUB_HOLDER, at: baton.at, stub: true }) },
      ]
    : [{ path: encName(cfg, k), buf: sealFile(cfg, json(baton)) }];
}

export async function setBaton(cfg, store, root, id, extra = {}) {
  const { baton, ops } = batonOps(cfg, root, id, extra);
  await store.writeBatch(ops, COMMIT_MESSAGE);
  return baton;
}

// 바통 하나를 지울 때의 파일들 (암호문과 0.1 PC용 자리표시·평문)
export const batonRemoves = (root, id) => [`${batonKey(root, id)}.enc`, batonKey(root, id)];
