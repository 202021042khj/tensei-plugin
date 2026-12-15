// 이 PC의 ~/.tensei 아래 파일 다루기: 잠금 파일, 원자적 JSON 쓰기, 로그.
// 백그라운드 업로드, 훅, 대시보드, CLI 가 같은 파일을 함께 쓰므로 여기서 한곳에 모은다. Node 기본 모듈만 쓴다.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { coded } from "./errors.mjs";
import { t } from "./i18n.mjs";
import { clockOffsetMs, locksDir, logPath } from "./env.mjs";

// ~/.tensei (TENSEI_HOME) 와 그 아래 경로는 lib/env.mjs 의 함수로 부를 때마다 읽는다 (tenseiHome(), logPath(), queueDir() …).
// 올릴 세션 대기열 (queue/<세션 ID>.json) 은 lib/uploader.mjs 가 쓰고, 저장소에서 세션을 지울 때 core 도 치운다.

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 저장소 경로와 JSON 키로 쓰는 이름 (컴퓨터 이름, 세션 ID): 영문·숫자·._- 만 받는다.
// '.' 와 '..' 는 경로 탈출이라 막는다. __proto__·constructor·prototype 은 객체 키로 쓰면 Object.prototype 을 건드릴 수 있어 막는다
// (삭제 기록·인덱스는 키 없이 저장소에 쓸 수만 있는 사람도 바꿀 수 있으므로, 거기서 읽은 이름도 이 검사를 거친다).
const RESERVED_NAMES = new Set([".", "..", "__proto__", "constructor", "prototype"]);
export const isStoreName = (v) => typeof v === "string" && /^[\w.-]+$/.test(v) && !RESERVED_NAMES.has(v);

// 자동 백업 일정(간격·커밋 간격·요청 한도로 쉬는 시간)을 잴 때 쓰는 시계.
// 테스트는 TENSEI_CLOCK_OFFSET_MS 로 시계를 앞으로 돌려, 몇 시간을 기다리지 않고 간격을 확인한다. 잠금 파일은 실제 시각을 쓴다.
export const clock = () => Date.now() + clockOffsetMs();

// JSON 으로 읽은 값이 평범한 객체({ ... })인지. 배열·null·문자열·숫자는 아니다.
// ~/.tensei 의 파일은 사람이 고치거나 쓰다 끊길 수 있으므로, 읽은 값은 늘 이걸로 확인하고 clean* 함수로 정리해서 쓴다.
export const isPlainObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// 읽은 객체의 [키, 값] 목록. "__proto__" 키는 뺀다 (JSON.parse 는 그 키를 그대로 만들지만, 새 객체에 옮겨 적으면 프로토타입이 바뀐다).
export const ownEntries = (o) => (isPlainObject(o) ? Object.entries(o).filter(([k]) => k !== "__proto__") : []);

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

// 임시 파일에 다 쓴 뒤 이름을 바꾼다. 읽는 쪽이 반쯤 쓴 파일을 보지 않는다.
// mode: 비밀 값이 든 파일(저장한 토큰)은 키 파일처럼 0o600 으로. 임시 파일부터 그 권한이라 이름을 바꿔도 그대로다.
/**
 * @param {string} file
 * @param {any} obj
 * @param {{ mode?: number }} [opts]
 */
export function writeJson(file, obj, { mode } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  fs.writeFileSync(tmp, JSON.stringify(obj), mode ? { mode } : undefined);
  for (let i = 0; ; i++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (e) {
      // Windows 는 다른 프로세스가 그 파일을 읽는 순간 rename 이 잠깐 실패할 수 있다.
      if (i >= 20 || !["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
        fs.rmSync(tmp, { force: true });
        throw e;
      }
      const until = Date.now() + 25;
      while (Date.now() < until) {
        /* 잠깐 기다림 (동기) */
      }
    }
  }
}

// 그 프로세스가 아직 살아 있는지. 권한이 없어 확인 못 하면 살아 있는 것으로 본다.
export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// 로그는 오류와 짧은 진행 기록만. 키·토큰은 절대 넣지 않는다 (오류 메시지에도 들어 있지 않다).
export function log(line) {
  try {
    const file = logPath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      if (fs.statSync(file).size > 1024 * 1024) fs.renameSync(file, `${file}.1`);
    } catch {
      /* 아직 없음 */
    }
    fs.appendFileSync(file, `${new Date().toISOString()} [${process.pid}] ${line}\n`);
  } catch {
    /* 로그를 못 써도 업로드는 계속한다 */
  }
}

// ---------- 잠금 파일 ----------
//
// locks/<name>.lock 에 { pid, at } 를 'wx'(없을 때만 만들기)로 쓴다. 잡고 있는 동안 HEARTBEAT 마다 파일 시각을 갱신한다.
// 오래된 잠금(stale): 그 프로세스가 죽었거나(전원이 꺼진 경우 등), 시각이 STALE 보다 오래 갱신되지 않았다.
// 오래된 잠금은 옆으로 치우고 다시 잡는다.

// 잠금 파일에서 읽은 { pid, at } 를 확인한다. 객체가 아니면 null (쓰다 만 잠금처럼 다룬다).
// pid 가 양의 정수가 아니면 null (살아 있는 프로세스로 보지 않으니 오래된 잠금이 된다). at 은 숫자일 때만 남긴다.
export function cleanLockInfo(o) {
  if (!isPlainObject(o)) return null;
  return { pid: Number.isInteger(o.pid) && o.pid > 0 ? o.pid : null, ...(Number.isFinite(o.at) ? { at: o.at } : {}) };
}

// 업로드 잠금. 백그라운드 업로드·직접 올리기가 잡고 올린다. 키 교체(rekey)도 이걸 잡아, 올리는 중인 업로드와 겹치지 않는다.
export const WORKER_LOCK = "worker";

const HEARTBEAT = 15 * 1000;
export const STALE = 2 * 60 * 1000;
const lockPath = (name) => path.join(locksDir(), `${name}.lock`);

function readLock(file) {
  try {
    const st = fs.statSync(file);
    let info = null;
    try {
      info = cleanLockInfo(JSON.parse(fs.readFileSync(file, "utf8")));
    } catch {
      /* 쓰는 중이거나 깨짐 */
    }
    return { info, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function isStale(l, staleMs) {
  if (!l) return false;
  const age = Date.now() - l.mtimeMs;
  if (!l.info) return age > 5000; // 쓰다 만 잠금 파일
  if (l.info.pid === process.pid) return false;
  return !pidAlive(l.info.pid) || age > staleMs;
}

// 지금 잡고 있는 (오래되지 않은) 잠금의 { pid, at }. 없으면 null.
export function lockHolder(name, { staleMs = STALE } = {}) {
  const l = readLock(lockPath(name));
  return l && !isStale(l, staleMs) ? l.info ?? { pid: null } : null;
}

// 반환: { release(), touch() } 또는 (wait 안에 못 잡으면) null
export async function acquireLock(name, { wait = 0, staleMs = STALE } = {}) {
  const file = lockPath(name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      return held(file);
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
    const l = readLock(file);
    if (isStale(l, staleMs)) {
      breakStale(file, l);
      continue;
    }
    if (Date.now() >= deadline) return null;
    await sleep(100 + Math.random() * 100);
  }
}

function breakStale(file, seen) {
  const aside = `${file}.stale-${process.pid}-${crypto.randomBytes(3).toString("hex")}`;
  try {
    fs.renameSync(file, aside);
  } catch {
    return; // 다른 프로세스가 먼저 치웠다
  }
  // 오래된 것으로 본 그 잠금을 치웠는지 확인한다. 그 사이 다른 프로세스가 새로 잡은 잠금이면 되돌린다.
  const moved = readLock(aside);
  if (moved?.info && seen?.info && moved.info.pid !== seen.info.pid && pidAlive(moved.info.pid)) {
    try {
      fs.linkSync(aside, file);
    } catch {
      /* 이미 다른 잠금이 있다 */
    }
  }
  fs.rmSync(aside, { force: true });
  log(t("log.staleLock", { file: path.basename(file), pid: seen?.info?.pid ?? "?" }));
}

function held(file) {
  const touch = () => {
    try {
      const now = new Date();
      fs.utimesSync(file, now, now);
    } catch {
      /* 무시 */
    }
  };
  const timer = setInterval(touch, HEARTBEAT);
  timer.unref();
  let released = false;
  return {
    touch,
    // 아직 내 잠금인지 (오래된 것으로 보고 다른 프로세스가 가져가지 않았는지)
    mine: () => readLock(file)?.info?.pid === process.pid,
    release() {
      if (released) return;
      released = true;
      clearInterval(timer);
      // 내 잠금일 때만 지운다 (오래된 것으로 보고 다른 프로세스가 가져갔을 수 있다).
      if (readLock(file)?.info?.pid === process.pid) fs.rmSync(file, { force: true });
    },
  };
}

// 잠금을 잡고 fn 을 실행한다. wait 안에 못 잡으면 오류.
// busyCode: 못 잡았을 때 오류에 붙이는 고정 코드 (lib/errors.mjs). 대시보드가 고른 언어로 알린다. busyKey: 그 오류의 문구 (lib/messages/*).
export async function withLock(name, fn, { wait = 5 * 60 * 1000, busyKey = "err.lockBusy", busyCode = "LOCK_BUSY" } = {}) {
  const lock = await acquireLock(name, { wait });
  if (!lock) throw coded(busyCode, busyKey);
  try {
    return await fn(lock);
  } finally {
    lock.release();
  }
}
