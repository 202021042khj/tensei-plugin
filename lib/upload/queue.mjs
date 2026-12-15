// 올릴 세션 대기열
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import * as core from "../core.mjs";
import { coded } from "../errors.mjs";
import { t } from "../i18n.mjs";
import { isPlainObject, lockHolder, log, readJson, WORKER_LOCK, writeJson } from "../local.mjs";
import { queueDir } from "../env.mjs";
import { childEnv, CLI, sameFile, sessionKey, validId } from "./common.mjs";

// ---------- 대기열 ----------

// 대기열 파일에서 읽은 항목을 확인한다. 형식이 틀리면 null (그 항목은 없는 것으로 보고, 가져갈 때 치운다).
//   sessionId: 파일 이름과 경로에 쓰므로 validId 인 것만. id 를 주면(파일 이름의 세션 ID) 그것과 같아야 한다.
//   transcriptPath: 비어 있지 않은 문자열. cwd: 문자열이 아니면 null. at: 숫자가 아니면 0.
//   want: "manual" | "resume" 만. title: cleanTitle 을 거친 것만. revive: true 일 때만.
/**
 * @param {any} o
 * @param {string} [id]
 * @returns {import("../types.mjs").QueueEntry | null}
 */
export function cleanQueueEntry(o, id) {
  if (!isPlainObject(o) || !validId(o.sessionId) || (id !== undefined && o.sessionId !== id)) return null;
  if (typeof o.transcriptPath !== "string" || !o.transcriptPath) return null;
  const title = core.cleanTitle(o.title);
  return {
    sessionId: o.sessionId,
    transcriptPath: o.transcriptPath,
    cwd: typeof o.cwd === "string" ? o.cwd : null,
    at: typeof o.at === "number" && Number.isFinite(o.at) ? o.at : 0,
    ...(o.want === "manual" || o.want === "resume" ? { want: o.want } : {}),
    ...(title ? { title } : {}),
    ...(o.revive === true ? { revive: true } : {}),
  };
}

// 대기열 파일 하나를 읽어 확인한 항목. 파일 이름(<세션 ID>.json 또는 <세션 ID>.json.taken-<pid>)의 세션 ID 와 맞아야 한다.
const readEntry = (f) => cleanQueueEntry(readJson(path.join(queueDir(), f), null), f.replace(/\.json(?:\.taken-\d+)?$/, ""));

// 반환: 적은 시각 (at). 업로드 프로세스는 처리한 항목의 at 을 진행 상황의 doneFor.reqAt 에 남긴다.
// want: 바로 올려 달라는 요청 ("manual" 직접 올리기, "resume" 끊긴 업로드). 없으면 다음 자동 백업 때 올라간다.
// 이미 적힌 항목의 want 는 지우지 않는다 (직접 올리기를 누른 뒤 훅이 같은 세션을 다시 적어도 요청이 남는다).
// title: 사용자가 붙인 제목 (/tensei:upload [제목]). want 처럼, 올라가기 전에 훅이 같은 세션을 다시 적어도 남긴다.
// revive: 그 세션 하나를 일부러 올려 달라는 요청 (직접 올리기). 저장소에서 지운 세션이어도 다시 올린다 (core.backupMany). want 처럼 남긴다.
/**
 * @param {import("../types.mjs").EnqueueInput} entry
 * @returns {number} 적은 시각 (at)
 */
export function enqueue({ sessionId, transcriptPath, cwd, want, title, revive }) {
  if (!validId(sessionId)) throw coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: sessionId });
  const file = path.join(queueDir(), `${sessionId}.json`);
  const at = Date.now();
  const old = cleanQueueEntry(readJson(file, null), sessionId);
  const w = want ?? old?.want;
  const ttl = core.cleanTitle(title) ?? core.cleanTitle(old?.title);
  const rv = revive || old?.revive;
  writeJson(file, { sessionId, transcriptPath, cwd: cwd ?? null, at, ...(w ? { want: w } : {}), ...(ttl ? { title: ttl } : {}), ...(rv ? { revive: true } : {}) });
  return at;
}

export function queued() {
  try {
    return fs.readdirSync(queueDir()).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
}

/** @type {() => import("../types.mjs").QueueEntry[]} */
export const readEntries = () => queued().map(readEntry).filter(Boolean);

// 대기열에서 아직 올리지 않은 변경이 있는 항목. 이미 올라간(또는 지워진) 세션의 항목은 여기서 치운다.
// 저장소에서 지운 세션(이 PC가 지워졌으면 모든 세션)도 치운다. 일부러 다시 올려 달라는 항목(revive)만 남긴다.
/**
 * @param {import("../types.mjs").Config} cfg
 * @returns {import("../types.mjs").QueueEntry[]}
 */
export function pendingEntries(cfg) {
  const state = core.loadState();
  const machineGone = core.localGone(cfg) === "machine";
  const excluded = core.excludedIds();
  const out = [];
  for (const e of readEntries()) {
    // 자동 백업에서 뺀 세션: 직접 올려 달라는 요청이 아니면 대기열에서 치운다
    if (excluded.has(e.sessionId) && e.want !== "manual" && validId(e.sessionId)) {
      fs.rmSync(path.join(queueDir(), `${e.sessionId}.json`), { force: true });
      continue;
    }
    if (!e.revive && validId(e.sessionId) && (machineGone || state[sessionKey(cfg, e.sessionId)]?.deleted)) {
      fs.rmSync(path.join(queueDir(), `${e.sessionId}.json`), { force: true });
      continue;
    }
    let st = null;
    try {
      st = fs.statSync(e.transcriptPath);
    } catch {
      /* 지워진 대화 기록 */
    }
    if (st && !sameFile(state[sessionKey(cfg, e.sessionId)], st)) out.push(e);
    else if (!e.want && validId(e.sessionId)) fs.rmSync(path.join(queueDir(), `${e.sessionId}.json`), { force: true });
  }
  return out;
}

export const orphans = () => {
  try {
    return fs.readdirSync(queueDir()).filter((f) => /^.+\.json\.taken-\d+$/.test(f) && !f.endsWith(`.taken-${process.pid}`));
  } catch {
    return [];
  }
};

// 죽은 업로드 프로세스가 가져갔던 항목을 되돌린다 (업로드 잠금을 잡은 뒤에만 부른다). 끊긴 업로드라 바로 이어서 올린다.
export function adoptOrphans() {
  for (const f of orphans()) {
    const fresh = path.join(queueDir(), f.replace(/\.taken-\d+$/, ""));
    const taken = path.join(queueDir(), f);
    try {
      const e = readEntry(f);
      if (e && !fs.existsSync(fresh)) writeJson(fresh, { ...e, want: e.want ?? "resume" });
      fs.rmSync(taken, { force: true });
    } catch {
      /* 다음에 */
    }
  }
}

// 대기열의 항목을 모두 가져간다 (이름을 …taken-<pid> 로). skip: 이번 실행에서 이미 실패한 세션.
// only: 세션 하나를 골라 올릴 때 그 세션 ID. 그 세션과, 같은 때 사용자가 직접 올려 달라고 한 세션(want: "manual")만 가져간다.
//   자동 백업을 기다리는 세션과 끊긴 업로드는 대기열에 남아 다음 자동 백업 때 올라간다.
export function takeAll(skip, only = null) {
  const out = [];
  const excluded = core.excludedIds();
  for (const f of queued()) {
    const id = f.replace(/\.json$/, "");
    if (skip.has(id)) continue;
    const want = readEntry(f)?.want;
    // 자동 백업에서 뺀 세션은 직접 올려 달라는 요청(manual)일 때만 올린다. 아니면 대기열에서 치운다.
    if (excluded.has(id) && want !== "manual") {
      fs.rmSync(path.join(queueDir(), f), { force: true });
      continue;
    }
    if (only && id !== only && want !== "manual") continue;
    const taken = path.join(queueDir(), `${f}.taken-${process.pid}`);
    try {
      fs.renameSync(path.join(queueDir(), f), taken);
    } catch {
      continue;
    }
    const entry = readEntry(path.basename(taken));
    if (entry) out.push({ entry, taken });
    else fs.rmSync(taken, { force: true });
  }
  return out;
}

// 실패한 항목을 대기열에 되돌린다. 곧바로 다시 하지 않도록 요청(want)은 지운다 (다음 자동 백업이나 직접 올리기 때 다시 한다).
export function putBack({ entry, taken }) {
  const fresh = path.join(queueDir(), `${entry.sessionId}.json`);
  try {
    if (!fs.existsSync(fresh)) {
      const { want, revive, ...rest } = entry;
      writeJson(fresh, rest);
    }
  } catch {
    /* 다음 턴에 훅이 다시 적는다 */
  }
  fs.rmSync(taken, { force: true });
}

export function workerAlive() {
  return !!lockHolder(WORKER_LOCK);
}

export function spawnWorker() {
  try {
    const child = spawn(process.execPath, [CLI, "upload", "--worker"], { detached: true, stdio: "ignore", windowsHide: true, env: childEnv() });
    child.on("error", (e) => log(t("log.spawnFailed", { error: e.message })));
    child.unref();
  } catch (e) {
    log(t("log.spawnFailed", { error: e.message }));
  }
}

// 이 PC의 대화 기록 파일들: 세션 ID → { file, mtimeMs }. 같은 세션 ID 가 여러 폴더에 있으면 가장 최근 것.
export function localTranscripts(cfg) {
  const projects = path.join(cfg.claudeHome, "projects");
  const best = new Map();
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return best;
  }
  for (const d of dirs) {
    let names = [];
    try {
      names = fs.readdirSync(path.join(projects, d)).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue; // 폴더가 아님
    }
    for (const f of names) {
      const sessionId = f.slice(0, -".jsonl".length);
      if (!validId(sessionId)) continue;
      const file = path.join(projects, d, f);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && !(best.get(sessionId)?.mtimeMs >= st.mtimeMs)) best.set(sessionId, { file, mtimeMs: st.mtimeMs });
      } catch {
        /* 그 사이 지워짐 */
      }
    }
  }
  return best;
}

// 이 PC의 Claude Code 대화 기록(~/.claude/projects/<폴더>/<세션 ID>.jsonl)을 모두 대기열에 넣는다. 반환: 넣은 세션 수
// 같은 세션 ID 가 여러 폴더에 있으면 (다른 폴더로 이어받은 경우) 가장 최근에 바뀐 것을 올린다. 작업 폴더는 대화 기록에서 읽는다.
export function queueLocalSessions(cfg) {
  const best = localTranscripts(cfg);
  const excluded = core.excludedIds();
  let n = 0;
  for (const [sessionId, { file }] of best) {
    if (excluded.has(sessionId)) continue;
    enqueue({ sessionId, transcriptPath: file, cwd: null });
    n++;
  }
  return n;
}
