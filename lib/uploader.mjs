// 백그라운드 업로드와 자동 백업 일정.
//
// 자동 백업은 턴마다 하지 않는다. 턴마다 커밋하면 GitHub 이 자동화 남용으로 볼 수 있고, 큰 세션은 훅 시간 안에 올릴 수도 없다.
//   1. Stop 훅은 바뀐 세션을 대기열(queue/<세션 ID>.json)에 적기만 한다 (네트워크 없음).
//      저장소마다 마지막 자동 백업에서 정한 간격(config.json 의 interval, 기본 60분)이 지났을 때만 업로드 프로세스
//      (`tensei upload --worker`)를 따로 띄우고 바로 끝난다. 업로드 프로세스는 대기열의 세션을 모두 커밋 하나로 올린다.
//      그래서 자동 커밋은 이 PC에서 저장소마다 간격당 하나를 넘지 않는다. interval 0 이면 자동으로는 올리지 않는다.
//   2. SessionEnd 훅(세션을 끝낼 때)도 같은 간격을 지킨다. 간격이 찼으면 바로 올리고, 아니면 간격이 차는 시각에 올리도록
//      예약 프로세스(`tensei upload --worker --when-due`, 이 PC에 하나)를 띄워 둔다. Claude Code 를 닫아도 PC가 켜져 있으면
//      그 시각에 마지막 몇 턴까지 올라간다 (꺼지면 다음에 Claude Code 를 켤 때). 세션을 몇 번 끝내도 자동 커밋은 간격당 하나다.
//   3. 직접 올리기(`tensei upload`, 대시보드의 '지금 올리기')는 간격과 상관없이 바로 올린다 (uploadNow).
//   4. 안전장치: 커밋과 커밋 사이는 저장소마다 최소 1분 (그 사이 들어온 요청은 다음 커밋에 함께 들어간다).
//      요청 한도(403/429)에 걸리면 저장소가 알려 준 시간만큼 이 PC의 업로드를 모두 쉰다.
//   5. 업로드 프로세스는 한 번에 하나만 돈다 (locks/worker.lock). 대기열 항목은 이름을 바꿔(…taken-<pid>) 가져가므로,
//      그 사이 훅이 같은 세션을 다시 적어도 사라지지 않는다. 조각마다 진행 상황을 적어, 끊겨도 다음에 이어서 올린다.
//      업로드 프로세스가 죽으면(작업 관리자, 오류, 절전) 다음 턴의 훅이 알아보고 이어서 올린다 (간격과 상관없이).
//   6. 결과는 세션마다 진행 상황 파일의 last 에, 오류는 logs/upload.log 에 남긴다. 훅은 last 를 한 번만 알린다.
//
// 알림은 사실만 말한다: 다 올라간 것만 "올렸습니다", 아직이면 "올리는 중".

import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as core from "./core.mjs";
import { coded, msgError } from "./errors.mjs";
import { describe, getLang, t } from "./i18n.mjs";
import { HOME, LOG_PATH, QUEUE_DIR, WORKER_LOCK, acquireLock, clock, isStoreName, lockHolder, log, pidAlive, readJson, sleep, withLock, writeJson } from "./local.mjs";

const QUEUE = QUEUE_DIR;
const SCHEDULE_PATH = path.join(HOME, "schedule.json");
const CLI = fileURLToPath(new URL("../bin/tensei.mjs", import.meta.url));
// 세션 끝에 예약한 자동 백업을 기다리는 프로세스 (이 PC에 하나)
const DEFERRED_LOCK = "deferred";
// 예약 프로세스가 시각을 다시 보는 간격. 그 사이 간격 설정이 바뀌거나, 직접 올려 남은 변경이 없어지거나, PC가 잠들었다 깨도 맞게 한다.
const DEFERRED_POLL = Number(process.env.TENSEI_DEFERRED_POLL_MS ?? 60 * 1000);
// 훅이 업로드를 기다려 주는 시간. 이 안에 끝나면 이번 턴에 바로 알린다.
const HOOK_WAIT = Number(process.env.TENSEI_HOOK_WAIT_MS ?? 1500);
// 이만큼 이상 올릴 때만 '올리는 중'을 알린다 (작은 업로드마다 두 번 알리지 않게).
const BIG_UPLOAD = 4;
// 저장소마다 커밋과 커밋 사이 최소 간격. 직접 올리기를 연달아 눌러도 1분에 커밋 하나를 넘지 않는다.
const MIN_GAP = Number(process.env.TENSEI_MIN_COMMIT_GAP_MS ?? 60 * 1000);
// 업로드 프로세스가 기다려 주는 최대 시간. 그보다 오래 쉬어야 하면 대기열에 남겨 두고 끝낸다 (다음 기회에 올린다).
const MAX_DEFER = 15 * 60 * 1000;
// 요청 한도에 걸렸는데 저장소가 시간을 알려 주지 않았을 때 쉬는 시간
const RATE_BACKOFF = 5 * 60 * 1000;

// 지금 바로 올리는 방법 (알림 문구에 함께 쓴다).
const uploadHow = () => t("hint.uploadHow");

const sameFile = (a, st) => !!a && a.bytes === st.size && a.mtimeMs === st.mtimeMs;
const seenFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".seen");
const hintFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".hint");
const runningFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".running");
// 저장소에서 지운 세션·PC라 자동 백업하지 않는다는 알림을 이 세션에서 이미 했는지
const goneFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".gone");
const validId = isStoreName;

function sessionKey(cfg, sessionId) {
  return core.stateKey(cfg, core.openStore(cfg), sessionId);
}

// ---------- 일정 (저장소마다) ----------
//
// schedule.json: { "<저장소 종류>:<저장소 이름>": { lastAutoAt, lastCommitAt, backoffUntil } } (모두 ms)
//   lastAutoAt: 마지막 자동 백업(턴이 끝날 때, 세션을 끝낼 때, 예약한 시각에)을 시작한 시각. 직접 올리기는 바꾸지 않는다.
//   lastCommitAt: 마지막으로 저장소에 커밋한 시각 (1분 간격 안전장치)
//   backoffUntil: 요청 한도에 걸려 이때까지 쉰다

const storeId = (cfg) => {
  const s = core.openStore(cfg);
  return `${s.kind}:${s.label}`;
};

export function loadSchedule(cfg) {
  return (readJson(SCHEDULE_PATH, {}) ?? {})[storeId(cfg)] ?? {};
}

// 훅·업로드 프로세스·대시보드가 함께 고치므로 잠깐 잠그고 고친다. 잠금을 못 잡아도(아주 드묾) 그냥 고친다.
async function updateSchedule(cfg, fn) {
  const lock = await acquireLock("schedule", { wait: 2000 });
  try {
    const all = readJson(SCHEDULE_PATH, {}) ?? {};
    const id = storeId(cfg);
    const s = all[id] ?? {};
    const r = fn(s);
    all[id] = s;
    writeJson(SCHEDULE_PATH, all);
    return r;
  } finally {
    lock?.release();
  }
}

// 다음 자동 백업을 할 수 있는 시각(ms). 자동 백업이 꺼져 있으면 null.
function dueAt(cfg, s, n = clock()) {
  if (!cfg.interval) return null;
  let last = s.lastAutoAt ?? 0;
  // 시계가 뒤로 돌아갔으면(사용자가 시각을 바꾼 경우 등) 기다리지 않는다.
  if (last > n + 60 * 1000) last = 0;
  return Math.max(last + cfg.interval * 60 * 1000, s.backoffUntil ?? 0);
}

// 다음 커밋까지 기다릴 시간: 1분 간격과 요청 한도로 쉬는 시간 가운데 긴 쪽
function commitWait(s, n = clock()) {
  const gap = Math.min(MIN_GAP, Math.max(0, (s.lastCommitAt ?? 0) + MIN_GAP - n));
  return Math.max(gap, (s.backoffUntil ?? 0) - n, 0);
}

// 상태 화면(`tensei status`, 대시보드)용
export function scheduleInfo(cfg) {
  const s = loadSchedule(cfg);
  const n = clock();
  const due = dueAt(cfg, s, n);
  const iso = (t) => (t ? new Date(t).toISOString() : null);
  return {
    interval: cfg.interval,
    intervalLabel: core.intervalLabel(cfg.interval),
    lastAutoAt: iso(s.lastAutoAt),
    lastCommitAt: iso(s.lastCommitAt),
    // 다음 자동 백업 시각. 이미 지났으면 지금(다음 턴에 올라간다). 꺼져 있으면 null.
    nextAutoAt: due === null ? null : iso(Math.max(due, n)),
    backoffUntil: (s.backoffUntil ?? 0) > n ? iso(s.backoffUntil) : null,
    // 아직 올리지 않은 변경이 있는 이 PC의 세션 (저장소에서 지운 세션은 빼고)
    pending: pendingEntries(cfg).map((e) => e.sessionId),
    // 이 PC가 저장소에서 지워졌다 (다시 연결하기 전에는 아무것도 올리지 않는다)
    machineDeleted: core.localGone(cfg) === "machine",
    uploading: workerAlive(),
    // 세션을 끝낸 뒤 남은 변경을 nextAutoAt 에 올리려고 기다리는 프로세스가 있는지 (Claude Code 를 닫아도 그 시각에 올라간다)
    scheduled: !!lockHolder(DEFERRED_LOCK),
  };
}

// "13:05" (오늘), "12-11 13:05" (다른 날)
export function clockLabel(iso) {
  const d = new Date(iso);
  const pad = (v) => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date(clock()).toDateString() ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

// ---------- 대기열 ----------

// 반환: 적은 시각 (at). 업로드 프로세스는 처리한 항목의 at 을 진행 상황의 doneFor.reqAt 에 남긴다.
// want: 바로 올려 달라는 요청 ("manual" 직접 올리기, "resume" 끊긴 업로드). 없으면 다음 자동 백업 때 올라간다.
// 이미 적힌 항목의 want 는 지우지 않는다 (직접 올리기를 누른 뒤 훅이 같은 세션을 다시 적어도 요청이 남는다).
// title: 사용자가 붙인 제목 (/tensei:upload [제목]). want 처럼, 올라가기 전에 훅이 같은 세션을 다시 적어도 남긴다.
// revive: 그 세션 하나를 일부러 올려 달라는 요청 (직접 올리기). 저장소에서 지운 세션이어도 다시 올린다 (core.backupMany). want 처럼 남긴다.
export function enqueue({ sessionId, transcriptPath, cwd, want, title, revive }) {
  if (!validId(sessionId)) throw coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: sessionId });
  const file = path.join(QUEUE, `${sessionId}.json`);
  const at = Date.now();
  const old = readJson(file, null);
  const w = want ?? old?.want;
  const ttl = core.cleanTitle(title) ?? core.cleanTitle(old?.title);
  const rv = revive || old?.revive;
  writeJson(file, { sessionId, transcriptPath, cwd: cwd ?? null, at, ...(w ? { want: w } : {}), ...(ttl ? { title: ttl } : {}), ...(rv ? { revive: true } : {}) });
  return at;
}

function queued() {
  try {
    return fs.readdirSync(QUEUE).filter((f) => f.endsWith(".json"));
  } catch {
    return [];
  }
}

const readEntries = () => queued().map((f) => readJson(path.join(QUEUE, f), null)).filter(Boolean);

// 대기열에서 아직 올리지 않은 변경이 있는 항목. 이미 올라간(또는 지워진) 세션의 항목은 여기서 치운다.
// 저장소에서 지운 세션(이 PC가 지워졌으면 모든 세션)도 치운다. 일부러 다시 올려 달라는 항목(revive)만 남긴다.
export function pendingEntries(cfg) {
  const state = core.loadState();
  const machineGone = core.localGone(cfg) === "machine";
  const out = [];
  for (const e of readEntries()) {
    if (!e.revive && validId(e.sessionId) && (machineGone || state[sessionKey(cfg, e.sessionId)]?.deleted)) {
      fs.rmSync(path.join(QUEUE, `${e.sessionId}.json`), { force: true });
      continue;
    }
    let st = null;
    try {
      st = fs.statSync(e.transcriptPath);
    } catch {
      /* 지워진 대화 기록 */
    }
    if (st && !sameFile(state[sessionKey(cfg, e.sessionId)], st)) out.push(e);
    else if (!e.want && validId(e.sessionId)) fs.rmSync(path.join(QUEUE, `${e.sessionId}.json`), { force: true });
  }
  return out;
}

const orphans = () => {
  try {
    return fs.readdirSync(QUEUE).filter((f) => /^.+\.json\.taken-\d+$/.test(f) && !f.endsWith(`.taken-${process.pid}`));
  } catch {
    return [];
  }
};

// 죽은 업로드 프로세스가 가져갔던 항목을 되돌린다 (업로드 잠금을 잡은 뒤에만 부른다). 끊긴 업로드라 바로 이어서 올린다.
function adoptOrphans() {
  for (const f of orphans()) {
    const fresh = path.join(QUEUE, f.replace(/\.taken-\d+$/, ""));
    const taken = path.join(QUEUE, f);
    try {
      const e = readJson(taken, null);
      if (e && !fs.existsSync(fresh)) writeJson(fresh, { ...e, want: e.want ?? "resume" });
      fs.rmSync(taken, { force: true });
    } catch {
      /* 다음에 */
    }
  }
}

// 대기열의 항목을 모두 가져간다 (이름을 …taken-<pid> 로). skip: 이번 실행에서 이미 실패한 세션.
function takeAll(skip) {
  const out = [];
  for (const f of queued()) {
    if (skip.has(f.replace(/\.json$/, ""))) continue;
    const taken = path.join(QUEUE, `${f}.taken-${process.pid}`);
    try {
      fs.renameSync(path.join(QUEUE, f), taken);
    } catch {
      continue;
    }
    const entry = readJson(taken, null);
    if (entry && validId(entry.sessionId)) out.push({ entry, taken });
    else fs.rmSync(taken, { force: true });
  }
  return out;
}

// 실패한 항목을 대기열에 되돌린다. 곧바로 다시 하지 않도록 요청(want)은 지운다 (다음 자동 백업이나 직접 올리기 때 다시 한다).
function putBack({ entry, taken }) {
  const fresh = path.join(QUEUE, `${entry.sessionId}.json`);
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

// ---------- 업로드 프로세스 ----------

// 대기열을 올린다. 처음 한 번은 대기열 전체를, 그 뒤로는 바로 올려 달라는 요청(want)이 남아 있는 동안 되풀이한다
// (그 사이 훅이 적어 둔 다음 턴은 다음 자동 백업 때 올라간다). 한 번에 가져간 세션은 모두 커밋 하나로 올린다.
// 다른 업로드 프로세스가 돌고 있으면 wait 동안 기다리고, 그래도 안 되면 { busy: true }.
// onProgress({ sessionId, done, total }), onResult({ sessionId, result }), onWait({ ms, reason: "gap" | "backoff" | "rate" })
// 반환: { busy, results: [{ sessionId, result }], deferredUntil? }
export async function runWorker({ wait = 0, onProgress = () => {}, onResult = () => {}, onWait = () => {} } = {}) {
  const results = [];
  const failed = new Set();
  const urgent = () => readEntries().some((e) => e.want && !failed.has(e.sessionId));
  let first = true;
  for (;;) {
    const lock = await acquireLock(WORKER_LOCK, { wait });
    if (!lock) return { busy: first, results };
    let deferredUntil = null;
    try {
      adoptOrphans();
      // 다른 PC가 저장소에 적어 둔 이 PC의 간격을 먼저 받아 쓴다 (실패해도 올리기는 그대로). 아래에서 설정을 새로 읽는다.
      if (first && queued().length) await syncSettings();
      for (;;) {
        if ((!first && !urgent()) || !queued().length) break;
        first = false;
        const cfg = core.loadConfig();
        if (!cfg.backend) break;

        // 커밋 간격(1분)과 요청 한도로 쉬는 시간을 지킨다. 기다리는 사이 들어온 요청도 이번 커밋에 함께 넣는다.
        const s = loadSchedule(cfg);
        const w = commitWait(s);
        if (w > MAX_DEFER) {
          deferredUntil = clock() + w;
          log(t("log.rateDeferred", { minutes: Math.ceil(w / 60000) }));
          break;
        }
        if (w > 0) {
          onWait({ ms: w, reason: (s.backoffUntil ?? 0) > clock() ? "backoff" : "gap" });
          await sleep(w);
        }
        const taken = takeAll(failed);
        if (!taken.length) break;
        for (const x of await uploadRound(cfg, taken, { lock, onProgress, onWait })) {
          if (x.result.status === "error") failed.add(x.sessionId);
          results.push(x);
          onResult(x);
        }
      }
    } finally {
      lock.release();
    }
    if (deferredUntil) return { busy: false, results, deferredUntil };
    // 잠금을 놓은 뒤 한 번 더 본다. 그 사이 들어온 직접 올리기 요청이 있으면 이어서 한다.
    if (!urgent()) return { busy: false, results };
    wait = 0;
  }
}

// 가져간 항목들을 커밋 하나로 올리고, 세션마다 결과를 진행 상황 파일에 남긴다.
async function uploadRound(cfg, taken, { lock, onProgress, onWait }) {
  const started = Date.now();
  const entries = taken.map((t) => t.entry);
  let rs;
  try {
    rs = await core.backupMany(cfg, entries, {
      onProgress: (p) => {
        lock.touch();
        onProgress(p);
      },
      // 요청 한도에 걸리면 저장소가 알려 준 시간만큼 기다렸다 이어 간다 (5분 넘게 기다려야 하면 그만두고 나중에).
      patient: {
        maxWait: 5 * 60 * 1000,
        onWait: (ms) => {
          log(t("log.rateWait", { seconds: Math.ceil(ms / 1000) }));
          onWait({ ms, reason: "rate" });
          updateSchedule(cfg, (s) => {
            s.backoffUntil = Math.max(s.backoffUntil ?? 0, clock() + ms);
          }).catch(() => {});
        },
      },
    });
  } catch (e) {
    log(t("log.uploadFailed", { count: entries.length, error: e.message }));
    if (e.code === "RATE_LIMIT") {
      await updateSchedule(cfg, (s) => {
        s.backoffUntil = Math.max(s.backoffUntil ?? 0, clock() + Math.max(e.waitMs ?? 0, RATE_BACKOFF));
      }).catch(() => {});
    }
    rs = entries.map(() => ({ status: "error", message: e.message, code: e.code, ...(e.msg ? { msg: e.msg } : {}), ...(e.params ? { params: e.params } : {}) }));
  }
  const up = rs.filter((r) => r.status === "uploaded" && r.written);
  if (up.length) {
    await updateSchedule(cfg, (s) => {
      s.lastCommitAt = clock();
    }).catch(() => {});
    log(t("log.uploaded", { count: up.length, chunks: up.reduce((a, r) => a + r.written, 0), seconds: Math.round((Date.now() - started) / 100) / 10 }));
  }
  return taken.map((t, i) => {
    const r = rs[i];
    record(cfg, t.entry, r);
    if (r.status === "error") putBack(t);
    else fs.rmSync(t.taken, { force: true });
    return { sessionId: t.entry.sessionId, result: r };
  });
}

function record(cfg, entry, r) {
  let st = null;
  try {
    st = fs.statSync(entry.transcriptPath);
  } catch {
    /* 지워짐 */
  }
  const doneFor = { bytes: r.bytes ?? st?.size ?? 0, mtimeMs: r.mtimeMs ?? st?.mtimeMs ?? 0, reqAt: entry.at ?? 0 };
  core.updateProgress(sessionKey(cfg, entry.sessionId), (p) => {
    p.running = null;
    p.doneFor = doneFor;
    // 알릴 일이 있을 때만 last 를 바꾼다 (변경 없음은 지난 결과를 지우지 않는다).
    if (r.status === "unchanged" || r.status === "no-transcript" || (r.status === "uploaded" && !r.written)) return;
    // 저장소에서 지웠다는 알림은 한 번만 (그 뒤 다시 확인할 때마다 알리지 않는다)
    if ((r.status === "deleted" || r.status === "machine-deleted") && p.last?.status === r.status) return;
    p.last = {
      id: `${Date.now()}-${process.pid}`,
      status: r.status,
      at: Date.now(),
      ...doneFor,
      ...(r.status === "uploaded" ? { label: r.label, messages: r.meta.messages, written: r.written } : {}),
      ...(r.status === "held-elsewhere" ? { holder: r.baton.holder, batonAt: r.baton.at } : {}),
      ...(r.message ? { message: r.message } : {}),
      // 문구 열쇠: 알릴 때(다음 턴의 훅) 그때의 언어로 다시 만든다
      ...(r.msg ? { msg: r.msg } : {}),
    };
  });
}

// ---------- 자동 백업 시작 ----------

// 간격이 찼고 올릴 변경이 있으면 이번 자동 백업을 차지한다(lastAutoAt). 훅·세션 끝·예약 프로세스가 모두 이걸 거치므로
// 누가 먼저 차지하든 자동 커밋은 저장소마다 간격당 하나다. 반환: 차지했는지
async function claimAuto(cfg) {
  if (!cfg.interval || !pendingEntries(cfg).length) return false;
  return updateSchedule(cfg, (s) => {
    const n = clock();
    if (dueAt(cfg, s, n) > n) return false;
    s.lastAutoAt = n;
    return true;
  });
}

// 차지했으면 업로드 프로세스를 띄운다. 반환: 띄웠는지
async function startAuto(cfg) {
  const go = await claimAuto(cfg);
  if (go) spawnWorker();
  return go;
}

// 죽은 업로드 프로세스(작업 관리자에서 끝냄, 오류, 절전 등)가 가져가다 만 항목이 있으면 이어서 올린다.
// 이미 차지한 자동 백업을 마저 하는 것이라 간격과 상관없다. 반환: 띄웠는지
function resumeOrphans() {
  if (!orphans().length || workerAlive()) return false;
  spawnWorker();
  return true;
}

// 예약 프로세스: 간격이 찰 때까지 기다렸다가 자동 백업을 한다. 이미 하나 돌고 있으면 바로 끝난다.
// 기다리는 사이 다른 쪽(다음 턴의 훅 등)이 먼저 올렸거나, 남은 변경이 없어졌거나, 자동 백업을 껐으면 그냥 끝난다.
export async function runDeferred() {
  const lock = await acquireLock(DEFERRED_LOCK);
  if (!lock) return;
  let claimed = false;
  try {
    for (;;) {
      // 오래된 잠금으로 보고 다른 예약 프로세스가 가져갔으면 (PC가 오래 잠들었다 깬 경우) 그쪽에 맡긴다.
      if (!lock.mine()) return;
      const cfg = core.loadConfig();
      if (!cfg.backend || !cfg.interval || !pendingEntries(cfg).length) return;
      const n = clock();
      const due = dueAt(cfg, loadSchedule(cfg), n);
      if (due <= n) {
        claimed = await claimAuto(cfg);
        if (claimed) break;
        continue; // 그 사이 다른 쪽이 차지했다 → 다음 간격까지 다시 기다린다
      }
      await sleep(Math.min(due - n, DEFERRED_POLL));
    }
  } finally {
    lock.release();
  }
  if (claimed) await runWorker({ wait: 10 * 60 * 1000 });
}

export function spawnDeferred() {
  try {
    const child = spawn(process.execPath, [CLI, "upload", "--worker", "--when-due"], { detached: true, stdio: "ignore", windowsHide: true, env: childEnv() });
    child.on("error", (e) => log(t("log.deferredSpawnFailed", { error: e.message })));
    child.unref();
  } catch (e) {
    log(t("log.deferredSpawnFailed", { error: e.message }));
  }
}

// ---------- 훅 ----------

// Stop 훅. 반환: 알릴 한 줄 (없으면 null). 네트워크를 쓰지 않고 곧바로 끝나며, 실패해도 Claude 작업을 막지 않는다.
export async function hookStop(cfg, { sessionId, transcriptPath, cwd }, { waitMs = HOOK_WAIT } = {}) {
  if (!sessionId || !transcriptPath || !fs.existsSync(transcriptPath)) return null;
  const sk = sessionKey(cfg, sessionId);
  const st = fs.statSync(transcriptPath);
  // 저장소에서 지운 세션·PC: 대기열에 적지 않고(네트워크도 쓰지 않는다) 세션마다 한 번만 알린다.
  const gone = core.localGone(cfg, sessionId);
  if (gone) {
    const msg = notice(sk, st, sessionId);
    const seen = fs.existsSync(goneFile(sk));
    writeMarker(goneFile(sk), "1");
    if (msg) return msg;
    if (seen) return null;
    return t("hook.warn", { message: gone === "machine" ? core.machineDeletedHelp(cfg.machine) : core.sessionDeletedHelp() });
  }
  const changed = !sameFile(core.loadState()[sk], st);
  const at = changed ? enqueue({ sessionId, transcriptPath, cwd }) : null;
  const started = (await startAuto(cfg)) || resumeOrphans();
  // 업로드 프로세스가 그 사이 이 PC의 새 이름을 받아 썼으면(다른 PC가 대시보드에서 이름을 바꿈) 결과는 새 이름의 키에 적힌다
  const keyNow = () => {
    const m = core.loadConfig().machine;
    return m === cfg.machine ? sk : sessionKey({ ...cfg, machine: m }, sessionId);
  };
  if (started && at) {
    const deadline = Date.now() + waitMs;
    // 이번에 적은 항목(또는 그 뒤에 다시 적힌 항목)을 처리할 때까지 잠깐 기다린다
    while (Date.now() < deadline && (core.loadProgress(keyNow())?.doneFor?.reqAt ?? -1) < at) await sleep(100);
  }
  const msg = notice(keyNow(), st, sessionId);
  if (msg || !changed || started) return msg;
  // 이번 턴은 다음 자동 백업 때 올라간다. 세션마다 처음 한 번만, 언제 올라가는지 짧게 알린다.
  if (fs.existsSync(hintFile(sk))) return null;
  writeMarker(hintFile(sk), "1");
  if (!cfg.interval) return t("hook.autoOff", { how: uploadHow() });
  return t("hook.autoSchedule", { interval: core.intervalLabel(cfg.interval), time: clockLabel(scheduleInfo(cfg).nextAutoAt), how: uploadHow() });
}

function notice(sk, st, sessionId) {
  const p = core.loadProgress(sk) ?? {};
  const last = p.last;
  // 진행 상황의 running 은 그 프로세스가 아직 업로드 잠금을 잡고 살아 있을 때만 믿는다
  // (작업 관리자에서 끝냈거나 죽은 업로드가 남긴 running 으로 '올리는 중'이라고 하지 않는다).
  const live = p.running && pidAlive(p.running.pid) && lockHolder(WORKER_LOCK)?.pid === p.running.pid;
  const running = live && !sameFile(p.doneFor, st) ? p.running : null;
  const pending = running ? t("hook.pendingTail", { done: running.done, total: running.total }) : "";
  if (last && last.id !== readMarker(seenFile(sk))) {
    writeMarker(seenFile(sk), last.id);
    switch (last.status) {
      case "uploaded":
        // 이번 턴 내용까지 다 올라갔을 때만 "지금까지의 대화"라고 말한다.
        if (sameFile(last, st)) return t("hook.uploadedAll", { label: last.label, messages: last.messages });
        return t("hook.uploadedUpTo", { label: last.label, messages: last.messages, pending });
      case "held-elsewhere":
        return t("hook.movedAway", { holder: last.holder, at: last.batonAt, sessionId });
      case "key-changed":
        return t("hook.warn", { message: describe(last) });
      case "deleted":
        writeMarker(goneFile(sk), "1");
        return t("hook.warn", { message: core.sessionDeletedHelp() });
      case "machine-deleted":
        writeMarker(goneFile(sk), "1");
        return t("hook.warn", { message: describe(last) });
      case "error":
        return t("hook.backupFailed", { message: describe(last), log: LOG_PATH });
    }
  }
  // '올리는 중'은 업로드 하나(업로드 프로세스 하나)에 한 번만 알린다.
  if (running && running.total >= BIG_UPLOAD && readMarker(runningFile(sk)) !== String(running.pid)) {
    writeMarker(runningFile(sk), String(running.pid));
    return t("hook.uploading", { done: running.done, total: running.total });
  }
  return null;
}

function readMarker(file) {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function writeMarker(file, v) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, v);
  } catch {
    /* 무시 */
  }
}

// SessionEnd 훅: 이 세션의 남은 변경을 적어 두고, 자동 백업 간격이 찼으면 바로, 아니면 간격이 차는 시각에 올린다.
// 마지막 몇 턴을 잃지 않게 하려는 것이다. 간격은 Stop 훅과 같이 지킨다 (/clear·다른 세션 이어 하기·`claude -p` 처럼
// 세션이 자주 끝나도 자동 커밋은 간격당 하나). Claude Code 는 SessionEnd 훅에 설정한 timeout(hooks.json 에서 10초, 없으면 1.5초)만
// 기다리고 출력도 보여 주지 않으므로, 대기열에 적고 업로드·예약 프로세스만 띄운 뒤 바로 끝난다.
// 자동 백업이 꺼져 있으면(interval 0) 아무것도 하지 않는다. 반환: "now" (바로 올림) | "scheduled" (예약) | null
export async function hookSessionEnd(cfg, { sessionId, transcriptPath, cwd }) {
  if (!cfg.interval) return null;
  // 저장소에서 지운 세션·PC는 적지 않는다 (위 hookStop)
  if (validId(sessionId) && transcriptPath && fs.existsSync(transcriptPath) && !core.localGone(cfg, sessionId)) {
    const st = fs.statSync(transcriptPath);
    if (!sameFile(core.loadState()[sessionKey(cfg, sessionId)], st)) enqueue({ sessionId, transcriptPath, cwd });
  }
  if ((await startAuto(cfg)) || resumeOrphans()) return "now";
  if (!pendingEntries(cfg).length) return null;
  if (!lockHolder(DEFERRED_LOCK)) spawnDeferred();
  return "scheduled";
}

// SessionStart 훅: 꺼지기 전에 다 못 올린 업로드나 바로 올려 달라는 요청이 남아 있으면 이어서 올리고,
// 아니면 간격이 찼을 때 자동 백업을 한다 (Claude 를 한동안 안 쓴 사이 남은 변경).
export async function resumePending(cfg) {
  if (orphans().length || readEntries().some((e) => e.want)) {
    if (!workerAlive()) spawnWorker();
    return true;
  }
  return startAuto(cfg);
}

// ---------- 직접 올리기 ----------

// `tensei upload`, 대시보드의 '지금 올리기', /tensei:upload 가 함께 쓴다. 간격과 상관없이 바로 올리고 끝날 때까지 기다린다.
//   sessionId 가 있으면 그 세션을 (이 PC의 Claude Code 기록에서 찾는다), 없으면 대기열에 남은 변경을 모두 올린다.
//   대기열에 남은 다른 세션의 변경도 같은 커밋에 함께 넣는다 (커밋 수를 줄이려고).
//   자동 백업 간격은 바꾸지 않는다. 다만 커밋 사이 1분 간격은 지킨다 (그 사이 누른 것은 함께 올라간다).
//   title: 그 세션에 붙일 제목 (세션 하나를 올릴 때만). 대화가 그대로여도 제목은 저장소에 쓴다.
//   announce: 결과를 호출한 쪽이 바로 보여 준다 (/tensei:upload). 다음 턴의 Stop 훅이 같은 결과를 또 알리지 않게 한다.
// 반환: { results: [{ sessionId, result }], nothing?: true, noClaude?: true, deferredUntil? }
//   noClaude: 올릴 것이 없는데, 이 기기에 Claude Code 대화 폴더(<claudeHome>/projects)부터 없다 (Claude Code 를 쓰지 않은 기기)
export async function uploadNow(cfg, { sessionId, transcriptPath, cwd, title, announce, onProgress, onResult, onWait } = {}) {
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfiguredInit");
  if (title != null && !sessionId) throw msgError("err.titleNeedsSession");
  let at = null, file = null;
  if (sessionId) {
    if (!validId(sessionId)) throw coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: sessionId });
    file = transcriptPath || findTranscript(cfg, sessionId);
    if (!file) throw coded("TRANSCRIPT_NOT_FOUND", "err.transcriptNotFound", { sessionId });
    // 세션 하나를 일부러 올린다: 저장소에서 지운 세션이어도 다시 올린다 (revive)
    at = enqueue({ sessionId, transcriptPath: file, cwd, want: "manual", title, revive: true });
  } else {
    const pend = pendingEntries(cfg);
    if (!pend.length && !orphans().length) {
      const noClaude = !fs.existsSync(path.join(cfg.claudeHome, "projects"));
      return { results: [], nothing: true, ...(noClaude ? { noClaude: true } : {}) };
    }
    // 남은 변경을 모두 바로 올려 달라고 표시한다.
    for (const e of pend) enqueue({ ...e, want: "manual" });
  }
  const r = await runWorker({ wait: 30 * 60 * 1000, onProgress, onResult, onWait });
  if (r.busy) throw coded("UPLOAD_BUSY", "err.uploadBusy");
  // 기다리는 사이 다른 업로드 프로세스가 이 세션을 대신 올렸으면 그 결과를 알린다.
  if (sessionId && !r.results.some((x) => x.sessionId === sessionId)) {
    const p = core.loadProgress(sessionKey(cfg, sessionId));
    const s = sessionStatus(cfg, sessionId, file);
    const result = s.uploaded
      ? { status: "unchanged" }
      : (p?.doneFor?.reqAt ?? -1) >= at && p?.last
        ? { status: p.last.status, message: p.last.message, ...(p.last.msg ? { msg: p.last.msg } : {}) }
        : r.deferredUntil
          ? pendingResult("upload.deferredRate", { time: clockLabel(new Date(r.deferredUntil).toISOString()) })
          : pendingResult("upload.notYet");
    r.results.push({ sessionId, result });
    onResult?.({ sessionId, result });
  }
  if (sessionId && announce) {
    // 이미 알린 결과다. 같은 커밋에 함께 올라간 다른 세션의 알림은 그대로 둔다 (그 세션에서는 아직 못 봤다).
    const last = core.loadProgress(sessionKey(cfg, sessionId))?.last;
    if (last) writeMarker(seenFile(sessionKey(cfg, sessionId)), last.id);
  }
  return r;
}

// /tensei:upload (MCP 도구 tensei_upload_session): 지금 이 대화를 바로 올리고 알릴 한 줄을 돌려준다.
// 세션은 스킬이 넘겨준 세션 ID(${CLAUDE_SESSION_ID})로 찾는다. 못 받았을 때만(예전 Claude Code 라 치환이 안 됐거나 형식이 틀림)
// 이 프로젝트 폴더(CLAUDE_PROJECT_DIR)의 Claude Code 기록에서 가장 최근에 바뀐 대화를 쓴다. /tensei:upload 를 입력한 바로 그 대화가
// 방금 기록됐으므로 거의 늘 맞지만, 같은 폴더에서 세션 여러 개를 동시에 쓰면 다른 세션일 수 있어 결과에 그렇게 적는다.
// 형식이 맞는 세션 ID 인데 기록이 없으면 다른 대화를 올리지 않고 오류로 알린다 (제목까지 엉뚱한 대화에 붙지 않게).
// 반환: { sessionId, status, message, found: "session-id" | "latest-in-project", title? }
export async function uploadCurrent(cfg, { sessionId, title, projectDir, onWait } = {}) {
  let id = validId(sessionId) ? sessionId : null;
  let file = id ? findTranscript(cfg, id) : null;
  let found = "session-id";
  if (id && !file) throw coded("TRANSCRIPT_NOT_FOUND", "err.transcriptNotFound", { sessionId: id });
  if (!file) {
    const cur = latestTranscript(cfg, projectDir);
    if (!cur) {
      throw msgError("err.noCurrentSession");
    }
    ({ sessionId: id, transcriptPath: file } = cur);
    found = "latest-in-project";
  }
  const named = core.cleanTitle(title);
  const r = await uploadNow(cfg, { sessionId: id, transcriptPath: file, title: named ?? undefined, announce: true, onWait });
  const result = r.results.find((x) => x.sessionId === id)?.result ?? pendingResult("upload.notYet");
  let message = uploadMessage(cfg, id, result, named);
  if (found === "latest-in-project") message += t("upload.latestNote", { sessionId: id });
  return { sessionId: id, status: result.status, message, found, ...(named ? { title: named } : {}) };
}

// 그 프로젝트 폴더의 Claude Code 기록 가운데 가장 최근에 바뀐 대화. 없으면 null.
export function latestTranscript(cfg, projectDir) {
  if (!projectDir) return null;
  const dir = path.join(cfg.claudeHome, "projects", core.encodeProjectDir(projectDir));
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return null;
  }
  for (const f of names) {
    const sessionId = f.slice(0, -".jsonl".length);
    if (!validId(sessionId)) continue;
    try {
      const st = fs.statSync(path.join(dir, f));
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { sessionId, transcriptPath: path.join(dir, f), mtimeMs: st.mtimeMs };
    } catch {
      /* 그 사이 지워짐 */
    }
  }
  return best && { sessionId: best.sessionId, transcriptPath: best.transcriptPath };
}

// 직접 올린 결과를 알릴 한 줄. Stop 훅의 알림과 같은 말을 쓴다. 저장소 이름과 메시지 수만 들어간다 (키·토큰은 없다).
export function uploadMessage(cfg, sessionId, r, title) {
  const named = title ? t("upload.named", { title }) : "";
  const m = { label: r.label, messages: r.meta?.messages, named };
  switch (r.status) {
    case "uploaded":
      // 저장소에서 지웠던 세션을 일부러 다시 올렸다 (삭제 기록에서 빠졌다)
      if (r.revived) return t("upload.revived", m);
      if (r.written) return t("upload.uploaded", m);
      // 대화는 그대로인데 제목만 바뀌어 커밋한 경우
      if (r.committed && title) return t("upload.titleOnly", m);
      return t("upload.already", m);
    case "unchanged":
      return t("upload.alreadyLabel", { label: core.openStore(cfg).label, named });
    case "held-elsewhere":
      return t("upload.held", { holder: r.baton.holder, sessionId });
    case "key-changed":
      return t("hook.warn", { message: describe(r) });
    case "no-transcript":
      return t("upload.noTranscript", { sessionId });
    case "deleted":
      return t("hook.warn", { message: core.sessionDeletedHelp() });
    case "machine-deleted":
      return t("hook.warn", { message: describe(r) });
    case "pending":
      return t("upload.pending", { message: describe(r) });
    default:
      return t("upload.failed", { message: r.message || r.msg ? describe(r) : t("upload.failedDefault"), log: LOG_PATH });
  }
}

// 아직 올라가지 않은 결과 (문구는 알릴 때의 언어로 다시 만들 수 있게 열쇠도 남긴다)
function pendingResult(key, params) {
  return { status: "pending", message: t(key, params), msg: { key, params: params ?? {} } };
}

// 띄우는 백그라운드 프로세스의 환경. 기록(logs/upload.log)을 이 프로세스와 같은 언어로 남기게 언어를 넘긴다.
function childEnv() {
  return { ...process.env, TENSEI_LANG: getLang() };
}

// 이 PC의 Claude Code 기록에서 세션 파일을 찾는다.
export function findTranscript(cfg, sessionId) {
  if (!validId(sessionId)) return null;
  const projects = path.join(cfg.claudeHome, "projects");
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const f = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// 그 세션의 지금 대화 기록이 다 올라가 있는지와, 마지막 업로드 결과
export function sessionStatus(cfg, sessionId, transcriptPath) {
  const sk = sessionKey(cfg, sessionId);
  let uploaded = false;
  try {
    uploaded = sameFile(core.loadState()[sk], fs.statSync(transcriptPath));
  } catch {
    /* 파일 없음 */
  }
  const p = core.loadProgress(sk);
  return { uploaded, last: p?.last ?? null, running: p?.running ?? null };
}

// `tensei config --interval`, 대시보드(POST /api/config, 이 PC의 POST /api/machine-settings)가 함께 쓴다.
// 이 PC의 설정을 바꾸고, 저장소의 이 PC 설정에도 적는다 (다른 PC의 대시보드에 보이고, 그 전에 다른 PC가 적어 둔 값보다 앞서게).
// 저장소에 적지 못해도(오프라인 등) 이 PC의 설정은 바뀐다. 다음에 맞출 때(syncSettings) 이 PC 쪽이 더 새로워 그때 적힌다.
// 반환: 바뀐 일정 정보
export async function setIntervalMinutes(v) {
  core.saveInterval(v);
  await syncSettings(core.loadConfig(), { localWins: true });
  return scheduleInfo(core.loadConfig());
}

// ---------- 저장소의 이 PC 설정 받아 쓰기 ----------
//
// 다른 PC가 대시보드에서 이 PC의 자동 백업 간격을 바꾸면 저장소에 적어 둔다 (core 의 'PC마다의 백업 설정').
// 이 PC는 다음 실행 때 읽어 자기 설정에 쓴다: 업로드 프로세스(runWorker)를 시작할 때, SessionStart 훅, `tensei status`·`tensei config`,
// 대시보드의 이 PC 설정 보기. Stop·SessionEnd 훅은 네트워크를 쓰지 않으므로 여기서 읽지 않는다.
// 무슨 일이 있어도 던지지 않는다 (설정 파일이 없거나, 읽지 못하거나, 네트워크가 안 돼도 업로드·훅은 그대로 간다). 오류는 기록만 한다.
// timeoutMs: 그 안에 끝나지 않으면 기다리지 않고 null (훅이 오래 걸리지 않게. 하던 일은 뒤에서 마저 한다).
// 반환: core.syncOwnSettings 의 결과 또는 null
export async function syncSettings(cfg, { localWins = false, timeoutMs = 0 } = {}) {
  const run = (async () => {
    try {
      cfg ??= core.loadConfig();
      if (!cfg.backend || core.localGone(cfg) === "machine") return null;
      const r = await core.syncOwnSettings(cfg, { localWins });
      if (r.action === "applied" && r.previous !== r.interval) log(t("log.settingsApplied", { from: core.intervalLabel(r.previous), to: core.intervalLabel(r.interval) }));
      return r;
    } catch (e) {
      try {
        log(t("log.settingsFailed", { error: e?.message ?? String(e) }));
      } catch {
        /* 기록도 못 하면 그냥 넘어간다 */
      }
      return null;
    }
  })();
  if (!timeoutMs) return run;
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
    timer.unref?.();
  });
  try {
    return await Promise.race([run, late]);
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 저장소 바꾸기 (대시보드 POST /api/store) ----------
//
// 이 PC만 새 저장소로 옮긴다. `tensei init` 처럼 core.setup 을 다시 하되:
//   - 컴퓨터 이름은 지금 이름 그대로 (요청에서 받지 않는다).
//   - 키: 비어 있는 새 저장소에는 새 키를 만든다 (core.setup 의 freshKey). 이 PC의 지금 키로 풀리는 저장소면 그 키를 쓰고,
//     다른 키를 쓰는 PC들의 저장소면 연결 코드가 필요하다고 멈춘다 (CONNECT_CODE_REQUIRED). 예전 키는 key.unused-<시각> 으로 남는다.
//   - 예전 저장소는 읽지도 쓰지도 않는다. 거기 올린 기록·바통·삭제 기록은 그대로다.
//   - 이 PC의 Claude Code 대화 기록을 모두 대기열에 넣는다. 올린 기록(state.json)·일정(schedule.json)은 저장소마다 따로라,
//     새 저장소에는 처음부터 다 올라간다. 자동 백업이 켜져 있으면 곧바로 한 번 올린다 (startAutoBackup).
//   - 업로드 잠금을 기다리지 않고 잡는다. 올리는 중(또는 키 교체·이 PC 기록 지우기 중)이면 BUSY 로 거절한다
//     (예전 저장소로 올리던 업로드가 도중에 새 설정을 읽어 섞이지 않게).
//   - 환경 변수(TENSEI_KEY·TENSEI_BACKEND·TENSEI_STORE·TENSEI_REPO)가 설정보다 먼저 쓰이는 중이면 바꿔도 소용이 없어 거절한다.
// body: { backend: "github" | "gitlab" | "folder", repo?, host?, store? }
// 반환: core.setup 의 결과에 대기열에 넣은 세션 수(queued)를 더한 것
const STORE_ENV = ["TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO"];

export async function changeStore(cfg, body) {
  if (!body || typeof body !== "object") throw coded("BAD_REQUEST", "ui.badRequest");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  if (!["github", "gitlab", "folder"].includes(body.backend)) throw coded("BACKEND_INVALID", "err.backendInvalid");
  for (const f of ["repo", "host", "store"]) if (body[f] !== undefined && body[f] !== null && typeof body[f] !== "string") throw coded("BAD_REQUEST", "ui.badRequest");
  const env = STORE_ENV.find((k) => process.env[k]);
  if (env) throw coded("STORE_ENV", "err.storeEnv", { name: env });
  const opts = { machine: cfg.machine, backend: body.backend, repo: body.repo ?? undefined, host: body.host ?? undefined, store: body.store ?? undefined };
  return withLock(
    WORKER_LOCK,
    async () => {
      const r = await core.setup(opts, { freshKey: true });
      return { ...r, queued: queueLocalSessions(core.loadConfig()) };
    },
    { wait: 0, busyCode: "BUSY", busyKey: "err.storeBusy" },
  );
}

// 이 PC의 Claude Code 대화 기록(~/.claude/projects/<폴더>/<세션 ID>.jsonl)을 모두 대기열에 넣는다. 반환: 넣은 세션 수
// 같은 세션 ID 가 여러 폴더에 있으면 (다른 폴더로 이어받은 경우) 가장 최근에 바뀐 것을 올린다. 작업 폴더는 대화 기록에서 읽는다.
export function queueLocalSessions(cfg) {
  const projects = path.join(cfg.claudeHome, "projects");
  const best = new Map();
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return 0;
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
  for (const [sessionId, { file }] of best) enqueue({ sessionId, transcriptPath: file, cwd: null });
  return best.size;
}

// 자동 백업 간격이 찼으면 (새 저장소는 아직 자동 백업한 적이 없어 바로 찬다) 업로드 프로세스를 띄운다. 꺼져 있으면 아무것도 안 한다.
// 반환: 띄웠는지
export function startAutoBackup(cfg) {
  return startAuto(cfg);
}
