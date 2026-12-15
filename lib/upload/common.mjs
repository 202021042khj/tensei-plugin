// 업로더가 함께 쓰는 값과 작은 도우미
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as core from "../core.mjs";
import { getLang, t } from "../i18n.mjs";
import { isStoreName } from "../local.mjs";

// 대기열 폴더(queueDir)·일정 파일(schedulePath) 경로와 아래 기준값(훅 대기·커밋 간격·예약 확인 간격)은
// lib/env.mjs 의 함수로 부를 때마다 읽는다 (TENSEI_HOOK_WAIT_MS, TENSEI_MIN_COMMIT_GAP_MS, TENSEI_DEFERRED_POLL_MS).

export const CLI = fileURLToPath(new URL("../../bin/tensei.mjs", import.meta.url));

// 세션 끝에 예약한 자동 백업을 기다리는 프로세스 (이 PC에 하나)
export const DEFERRED_LOCK = "deferred";

// 예약 프로세스가 시각을 다시 보는 간격 (deferredPollMs). 그 사이 간격 설정이 바뀌거나, 직접 올려 남은 변경이 없어지거나, PC가 잠들었다 깨도 맞게 한다.
// 훅이 업로드를 기다려 주는 시간 (hookWaitMs). 이 안에 끝나면 이번 턴에 바로 알린다.

// 이만큼 이상 올릴 때만 '올리는 중'을 알린다 (작은 업로드마다 두 번 알리지 않게).
export const BIG_UPLOAD = 4;

// 저장소마다 커밋과 커밋 사이 최소 간격 (minCommitGapMs). 직접 올리기를 연달아 눌러도 1분에 커밋 하나를 넘지 않는다.

// 업로드 프로세스가 기다려 주는 최대 시간. 그보다 오래 쉬어야 하면 대기열에 남겨 두고 끝낸다 (다음 기회에 올린다).
export const MAX_DEFER = 15 * 60 * 1000;

// 요청 한도에 걸렸는데 저장소가 시간을 알려 주지 않았을 때 쉬는 시간
export const RATE_BACKOFF = 5 * 60 * 1000;

// 지금 바로 올리는 방법 (알림 문구에 함께 쓴다).
export const uploadHow = () => t("hint.uploadHow");

export const sameFile = (a, st) => !!a && a.bytes === st.size && a.mtimeMs === st.mtimeMs;

export const seenFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".seen");

export const hintFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".hint");

export const runningFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".running");

// 저장소에서 지운 세션·PC라 자동 백업하지 않는다는 알림을 이 세션에서 이미 했는지
export const goneFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".gone");

// 처음 올리는 큰 세션을 이미 알렸는지
export const largeFile = (sk) => core.progressFile(sk).replace(/\.json$/, ".large");

export const validId = isStoreName;

export function sessionKey(cfg, sessionId) {
  return core.stateKey(cfg, core.openStore(cfg), sessionId);
}

export function writeMarker(file, v) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, v);
  } catch {
    /* 무시 */
  }
}

// 띄우는 백그라운드 프로세스의 환경. 기록(logs/upload.log)을 이 프로세스와 같은 언어로 남기게 언어를 넘긴다.
export function childEnv() {
  return { ...process.env, TENSEI_LANG: getLang() };
}
