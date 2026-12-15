// 자동 백업 일정 (저장소마다)
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import * as core from "../core.mjs";
import { acquireLock, clock, isPlainObject, lockHolder, ownEntries, readJson, writeJson } from "../local.mjs";
import { minCommitGapMs, schedulePath } from "../env.mjs";
import { DEFERRED_LOCK } from "./common.mjs";
import { pendingEntries, workerAlive } from "./queue.mjs";
import { syncSettings } from "./settings.mjs";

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

// schedule.json 에서 읽은 값을 확인한다. 객체가 아니면 빈 일정. 저장소마다의 값은 cleanScheduleEntry 로.
/** @returns {Record<string, { lastAutoAt?: number, lastCommitAt?: number, backoffUntil?: number }>} */
export function cleanSchedule(o) {
  /** @type {ReturnType<typeof cleanSchedule>} */
  const all = {};
  for (const [id, s] of ownEntries(o)) if (isPlainObject(s)) all[id] = cleanScheduleEntry(s);
  return all;
}

// 저장소 하나의 일정. 시각(ms)은 숫자일 때만 남긴다 (문자열이 섞이면 다음 백업 시각 계산이 틀어진다). 없는 값은 '아직 없음'.
/** @returns {{ lastAutoAt?: number, lastCommitAt?: number, backoffUntil?: number }} */
export function cleanScheduleEntry(s) {
  /** @type {ReturnType<typeof cleanScheduleEntry>} */
  const out = {};
  for (const k of ["lastAutoAt", "lastCommitAt", "backoffUntil"]) if (typeof s?.[k] === "number" && Number.isFinite(s[k])) out[k] = s[k];
  return out;
}

const readSchedule = () => cleanSchedule(readJson(schedulePath(), {}));

export function loadSchedule(cfg) {
  return readSchedule()[storeId(cfg)] ?? {};
}

// 훅·업로드 프로세스·대시보드가 함께 고치므로 잠깐 잠그고 고친다. 잠금을 못 잡아도(아주 드묾) 그냥 고친다.
export async function updateSchedule(cfg, fn) {
  const lock = await acquireLock("schedule", { wait: 2000 });
  try {
    const all = readSchedule();
    const id = storeId(cfg);
    const s = all[id] ?? {};
    const r = fn(s);
    all[id] = s;
    writeJson(schedulePath(), all);
    return r;
  } finally {
    lock?.release();
  }
}

// 다음 자동 백업을 할 수 있는 시각(ms). 자동 백업이 꺼져 있으면 null.
export function dueAt(cfg, s, n = clock()) {
  if (!cfg.interval) return null;
  let last = s.lastAutoAt ?? 0;
  // 시계가 뒤로 돌아갔으면(사용자가 시각을 바꾼 경우 등) 기다리지 않는다.
  if (last > n + 60 * 1000) last = 0;
  return Math.max(last + cfg.interval * 60 * 1000, s.backoffUntil ?? 0);
}

// 다음 커밋까지 기다릴 시간: 1분 간격과 요청 한도로 쉬는 시간 가운데 긴 쪽
// minGap: 커밋 사이 최소 간격 (기본은 TENSEI_MIN_COMMIT_GAP_MS, 1분)
export function commitWait(s, n = clock(), minGap = minCommitGapMs()) {
  const gap = Math.min(minGap, Math.max(0, (s.lastCommitAt ?? 0) + minGap - n));
  return Math.max(gap, (s.backoffUntil ?? 0) - n, 0);
}

// 상태 화면(`tensei status`, 대시보드)용
// n: 지금 시각 (기본은 일정용 시계 clock())
export function scheduleInfo(cfg, n = clock()) {
  const s = loadSchedule(cfg);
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
// now: 오늘인지 견줄 지금 시각 (기본은 clock())
export function clockLabel(iso, now = clock()) {
  const d = new Date(iso);
  const pad = (v) => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.toDateString() === new Date(now).toDateString() ? hm : `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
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
