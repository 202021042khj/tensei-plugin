// 저장소의 이 PC 설정 받아 쓰기, 저장소 바꾸기
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import * as core from "../core.mjs";
import { coded } from "../errors.mjs";
import { t } from "../i18n.mjs";
import { log, withLock, WORKER_LOCK } from "../local.mjs";
import { queueLocalSessions } from "./queue.mjs";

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
