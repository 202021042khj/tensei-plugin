// 백그라운드 업로드 프로세스와 자동 백업 시작
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import fs from "node:fs";
import { spawn } from "node:child_process";
import * as core from "../core.mjs";
import { t } from "../i18n.mjs";
import { acquireLock, clock, log, sleep, WORKER_LOCK } from "../local.mjs";
import { deferredPollMs } from "../env.mjs";
import { childEnv, CLI, DEFERRED_LOCK, MAX_DEFER, RATE_BACKOFF, sessionKey } from "./common.mjs";
import { adoptOrphans, orphans, pendingEntries, putBack, queued, readEntries, spawnWorker, takeAll, workerAlive } from "./queue.mjs";
import { commitWait, dueAt, loadSchedule, updateSchedule } from "./schedule.mjs";
import { syncSettings } from "./settings.mjs";

// ---------- 업로드 프로세스 ----------

// 대기열을 올린다. 처음 한 번은 대기열 전체를, 그 뒤로는 바로 올려 달라는 요청(want)이 남아 있는 동안 되풀이한다
// (그 사이 훅이 적어 둔 다음 턴은 다음 자동 백업 때 올라간다). 한 번에 가져간 세션은 모두 커밋 하나로 올린다.
// only: 세션 하나를 골라 올릴 때 그 세션 ID. 그 세션(과 같은 때 직접 올려 달라고 한 세션)만 올리고,
//   자동 백업을 기다리는 세션과 끊긴 업로드는 건드리지 않는다 (takeAll).
// 다른 업로드 프로세스가 돌고 있으면 wait 동안 기다리고, 그래도 안 되면 { busy: true }.
// onProgress({ sessionId, done, total }), onResult({ sessionId, result }), onWait({ ms, reason: "gap" | "backoff" | "rate" })
// 반환: { busy, results: [{ sessionId, result }], deferredUntil? }
/**
 * @param {{ wait?: number, only?: string | null, onProgress?: (p: any) => void, onResult?: (p: any) => void, onWait?: (p: any) => void }} [opts]
 * @returns {Promise<import("../types.mjs").UploadRun>}
 */
export async function runWorker({ wait = 0, only = null, onProgress = () => {}, onResult = () => {}, onWait = () => {} } = {}) {
  const results = [];
  const failed = new Set();
  const mine = (e) => !only || e.sessionId === only || e.want === "manual";
  const urgent = () => readEntries().some((e) => mine(e) && e.want && !failed.has(e.sessionId));
  const waiting = () => (only ? readEntries().some(mine) : queued().length > 0);
  let first = true;
  for (;;) {
    const lock = await acquireLock(WORKER_LOCK, { wait });
    if (!lock) return { busy: first, results };
    let deferredUntil = null;
    try {
      // 끊긴 업로드는 대기열 전체를 올리는 실행이 이어 간다. 세션 하나만 올릴 때는 건드리지 않는다.
      if (!only) adoptOrphans();
      // 다른 PC가 저장소에 적어 둔 이 PC의 간격을 먼저 받아 쓴다 (실패해도 올리기는 그대로). 아래에서 설정을 새로 읽는다.
      if (first && waiting()) await syncSettings();
      for (;;) {
        if ((!first && !urgent()) || !waiting()) break;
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
        const taken = takeAll(failed, only);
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
    log(t("log.uploaded", { count: up.length, commits: up[0].commits?.length ?? 0, chunks: up.reduce((a, r) => a + r.written, 0), seconds: Math.round((Date.now() - started) / 100) / 10 }));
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
export async function startAuto(cfg) {
  const go = await claimAuto(cfg);
  if (go) spawnWorker();
  return go;
}

// 죽은 업로드 프로세스(작업 관리자에서 끝냄, 오류, 절전 등)가 가져가다 만 항목이 있으면 이어서 올린다.
// 이미 차지한 자동 백업을 마저 하는 것이라 간격과 상관없다. 반환: 띄웠는지
export function resumeOrphans() {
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
      await sleep(Math.min(due - n, deferredPollMs()));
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

// 자동 백업 간격이 찼으면 (새 저장소는 아직 자동 백업한 적이 없어 바로 찬다) 업로드 프로세스를 띄운다. 꺼져 있으면 아무것도 안 한다.
// 반환: 띄웠는지
export function startAutoBackup(cfg) {
  return startAuto(cfg);
}
