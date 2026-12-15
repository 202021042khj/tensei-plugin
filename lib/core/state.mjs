// 로컬 상태 (변경 없는 턴은 네트워크 없이 건너뛰기 위해)
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import path from "node:path";
import crypto from "node:crypto";
import { isPlainObject, ownEntries, readJson, writeJson } from "../local.mjs";
import { statePath, uploadsDir } from "../env.mjs";


// ---------- 로컬 상태 (변경 없는 턴은 네트워크 없이 건너뛰기 위해) ----------

// state.json: 세션마다 마지막으로 다 올린 기록 { bytes, mtimeMs, hashes, root, fmt } 와 키 확인 캐시.
// 여러 프로세스(백그라운드 업로드, 대시보드, 훅)가 함께 고치므로, 고칠 때마다 새로 읽고 곧바로 쓴다 (오래 들고 있지 않는다).

/** @returns {Record<string, any>} state.json: 세션 키 → UploadState (types.d.mts), 그리고 키 확인 캐시 (문자열) */
export function loadState() {
  return cleanState(readJson(statePath(), {}));
}

const isNum = (v) => typeof v === "number" && Number.isFinite(v);

// state.json 에서 읽은 값을 확인한다. 객체가 아니면 빈 상태. 값은 문자열(키 확인 캐시, 지운 PC 표시)이나 세션 기록만 남긴다.
/** @returns {Record<string, any>} */
export function cleanState(o) {
  /** @type {Record<string, any>} */
  const s = {};
  for (const [k, v] of ownEntries(o)) {
    if (typeof v === "string") s[k] = v;
    else {
      const u = cleanUploadState(v);
      if (u) s[k] = u;
    }
  }
  return s;
}

// 세션 하나의 기록. 형식이 틀리면 null (기록이 없는 것으로 본다: 다음 백업은 처음부터 다 올린다).
// 조각 해시(hashes)·위치(root)가 틀린 기록을 믿으면 바뀐 조각을 올리지 않고 넘어갈 수 있으므로, 고치지 않고 통째로 버린다.
//   { deleted: true, at }: 저장소에서 지운 세션 표시
//   { bytes, mtimeMs, hashes, packed, root, fmt }: 마지막으로 다 올린 기록
/** @returns {import("../types.mjs").UploadState | { deleted: true, at?: string } | null} */
export function cleanUploadState(v) {
  if (!isPlainObject(v)) return null;
  if (v.deleted) return { deleted: true, ...(typeof v.at === "string" ? { at: v.at } : {}) };
  if (!isNum(v.bytes) || !isNum(v.mtimeMs)) return null;
  if (v.hashes != null && !(Array.isArray(v.hashes) && v.hashes.every((h) => typeof h === "string"))) return null;
  if (v.root != null && typeof v.root !== "string") return null;
  return {
    bytes: v.bytes,
    mtimeMs: v.mtimeMs,
    ...(v.hashes != null ? { hashes: v.hashes } : {}),
    ...(Number.isInteger(v.packed) && v.packed >= 0 ? { packed: v.packed } : {}),
    ...(v.root != null ? { root: v.root } : {}),
    ...(typeof v.fmt === "string" || isNum(v.fmt) ? { fmt: v.fmt } : {}),
  };
}

/** @param {(s: Record<string, any>) => void} fn */
export function updateState(fn) {
  const s = loadState();
  fn(s);
  writeJson(statePath(), s);
}

/** @type {(cfg: import("../types.mjs").Config, store: import("../types.mjs").Store, id: string) => string} */
export const stateKey = (cfg, store, id) => `${store.kind}:${store.label}:${cfg.machine}:${id}`;

// 캐시된 조각 해시는 같은 위치(root)에 올린 것일 때만 믿는다. 키를 바꿔 위치가 옮겨졌으면 처음부터 다시 올린다.
export const sameRoot = (prev, root) => !!prev && (prev.root ?? "") === root;

// 올리는 중인 세션의 진행 상황: uploads/<세션 키 해시>.json
//   { root, fmt, landed: { <조각 번호>: { h, blob? } }, running: { done, total, at, pid } | null, last, doneFor }
//   landed: 저장소에 이미 올라간 조각 (인덱스에는 아직 반영 전). GitHub 은 커밋 전 blob 의 sha 다.
//   last, doneFor: 백그라운드 업로드의 마지막 결과 (lib/uploader.mjs 가 쓰고, 훅이 읽어 알린다).
// 이 파일은 그 세션을 올리는 프로세스 하나만 쓴다 (백그라운드 업로드는 하나만 돈다).
export const progressFile = (sk) => path.join(uploadsDir(), `${crypto.createHash("sha256").update(sk).digest("hex").slice(0, 24)}.json`);

/** @type {(sk: string) => import("../types.mjs").Progress | null} */
export const loadProgress = (sk) => cleanProgress(readJson(progressFile(sk), null));

// 진행 상황 파일에서 읽은 값을 확인한다. 객체가 아니면 null (진행 상황이 없는 것으로). 형식이 틀린 값은 뺀다.
//   landed: 조각 번호(p0, s3 …)와 해시가 맞는 것만 (틀린 것을 믿으면 올리지 않은 조각을 올린 것으로 볼 수 있다)
//   running: { done, total, at, pid } 가 모두 숫자일 때만, 아니면 null (올리는 중이 아닌 것으로)
//   last: 알릴 결과. id·status 가 문자열일 때만 (아니면 알릴 것이 없는 것으로). 안의 값도 형식이 맞는 것만.
/** @returns {import("../types.mjs").Progress | null} */
export function cleanProgress(o) {
  if (!isPlainObject(o)) return null;
  /** @type {import("../types.mjs").Progress} */
  const p = {};
  if (typeof o.root === "string") p.root = o.root;
  if (typeof o.fmt === "string" || isNum(o.fmt)) p.fmt = o.fmt;
  if (typeof o.kind === "string") p.kind = o.kind;
  if (isPlainObject(o.landed)) {
    p.landed = {};
    for (const [k, v] of ownEntries(o.landed)) {
      if (/^[ps]\d+$/.test(k) && isPlainObject(v) && typeof v.h === "string") p.landed[k] = { h: v.h, ...(typeof v.blob === "string" ? { blob: v.blob } : {}) };
    }
  }
  if ("running" in o) {
    const r = o.running;
    p.running = isPlainObject(r) && Number.isInteger(r.done) && Number.isInteger(r.total) && isNum(r.at) && Number.isInteger(r.pid) ? { done: r.done, total: r.total, at: r.at, pid: r.pid } : null;
  }
  const last = cleanLast(o.last);
  if (last) p.last = last;
  const d = o.doneFor;
  if (isPlainObject(d) && isNum(d.bytes) && isNum(d.mtimeMs) && isNum(d.reqAt)) p.doneFor = { bytes: d.bytes, mtimeMs: d.mtimeMs, reqAt: d.reqAt };
  if (typeof o.reviveOf === "string") p.reviveOf = o.reviveOf;
  return p;
}

// 진행 상황의 last (lib/upload/worker.mjs 의 record 가 쓴다)
function cleanLast(l) {
  if (!isPlainObject(l) || typeof l.id !== "string" || typeof l.status !== "string") return null;
  /** @type {Record<string, any>} */
  const out = { id: l.id, status: l.status };
  for (const k of ["at", "bytes", "mtimeMs", "reqAt", "messages", "written"]) if (isNum(l[k])) out[k] = l[k];
  for (const k of ["label", "holder", "message"]) if (typeof l[k] === "string") out[k] = l[k];
  // batonAt 은 다른 PC의 바통에서 그대로 옮겨 온 값이라 예전 형식(숫자)도 받는다
  if (typeof l.batonAt === "string" || Number.isFinite(l.batonAt)) out.batonAt = l.batonAt;
  if (isPlainObject(l.msg) && typeof l.msg.key === "string") out.msg = { key: l.msg.key, ...(isPlainObject(l.msg.params) ? { params: l.msg.params } : {}) };
  return out;
}

/**
 * @param {string} sk
 * @param {(p: import("../types.mjs").Progress) => void} fn
 * @returns {import("../types.mjs").Progress}
 */
export function updateProgress(sk, fn) {
  const p = loadProgress(sk) ?? {};
  fn(p);
  writeJson(progressFile(sk), p);
  return p;
}

// 인덱스(세션 목록)를 읽고 고쳐 쓰는 동안 잡는 잠금. 백그라운드 업로드와 이어받기가 서로의 세션을 지우지 않게 한다.
export const INDEX_LOCK = "index";
