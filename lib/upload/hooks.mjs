// Claude Code 훅 (Stop·SessionStart·SessionEnd)
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import fs from "node:fs";
import * as core from "../core.mjs";
import { describe, t } from "../i18n.mjs";
import { lockHolder, pidAlive, sleep, WORKER_LOCK } from "../local.mjs";
import { hookWaitMs, logPath } from "../env.mjs";
import { BIG_UPLOAD, DEFERRED_LOCK, goneFile, hintFile, largeFile, runningFile, sameFile, seenFile, sessionKey, uploadHow, validId, writeMarker } from "./common.mjs";
import { enqueue, orphans, pendingEntries, readEntries, spawnWorker, workerAlive } from "./queue.mjs";
import { clockLabel, scheduleInfo } from "./schedule.mjs";
import { resumeOrphans, spawnDeferred, startAuto } from "./worker.mjs";

// ---------- 훅 ----------

// Stop 훅. 반환: 알릴 한 줄 (없으면 null). 네트워크를 쓰지 않고 곧바로 끝나며, 실패해도 Claude 작업을 막지 않는다.
export async function hookStop(cfg, { sessionId, transcriptPath, cwd }, { waitMs = hookWaitMs() } = {}) {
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
  // 자동 백업에서 뺀 세션: 대기열에 적지 않고 알리지도 않는다 (직접 올리기만 된다)
  if (core.isExcluded(sessionId)) return null;
  const changed = !sameFile(core.loadState()[sk], st);
  const at = changed ? enqueue({ sessionId, transcriptPath, cwd }) : null;
  // 처음 올리는 큰 세션: 세션마다 한 번, 오래 걸릴 수 있고 자동 백업에서 뺄 수 있다고 알린다 (올리기는 그대로 한다)
  const large = changed && st.size >= core.largeBytes() && core.neverUploaded(cfg, sessionId) && !fs.existsSync(largeFile(sk));
  if (large) writeMarker(largeFile(sk), "1");
  const largeNote = large ? t("hook.largeFirst", { mb: Math.round(st.size / 1048576), sessionId }) : null;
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
  // 알림은 한 줄이어야 한다 (Claude Code 가 한 줄로 보여 준다)
  if (largeNote) return msg ? `${largeNote} · ${msg}` : largeNote;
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
        return t("hook.backupFailed", { message: describe(last), log: logPath() });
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

// SessionEnd 훅: 이 세션의 남은 변경을 적어 두고, 자동 백업 간격이 찼으면 바로, 아니면 간격이 차는 시각에 올린다.
// 마지막 몇 턴을 잃지 않게 하려는 것이다. 간격은 Stop 훅과 같이 지킨다 (/clear·다른 세션 이어 하기·`claude -p` 처럼
// 세션이 자주 끝나도 자동 커밋은 간격당 하나). Claude Code 는 SessionEnd 훅에 설정한 timeout(hooks.json 에서 10초, 없으면 1.5초)만
// 기다리고 출력도 보여 주지 않으므로, 대기열에 적고 업로드·예약 프로세스만 띄운 뒤 바로 끝난다.
// 자동 백업이 꺼져 있으면(interval 0) 아무것도 하지 않는다. 반환: "now" (바로 올림) | "scheduled" (예약) | null
export async function hookSessionEnd(cfg, { sessionId, transcriptPath, cwd }) {
  if (!cfg.interval) return null;
  // 저장소에서 지운 세션·PC는 적지 않는다 (위 hookStop)
  if (validId(sessionId) && transcriptPath && fs.existsSync(transcriptPath) && !core.localGone(cfg, sessionId) && !core.isExcluded(sessionId)) {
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
