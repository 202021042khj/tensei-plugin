// 환경 변수와 ~/.tensei 아래 경로를 읽는 곳. Node 기본 모듈만 쓴다.
//
// 모두 함수다: 불러올 때가 아니라 부를 때마다 process.env 를 읽는다.
// 그래서 한 프로세스 안에서도 환경 변수(TENSEI_HOME, 기준값 등)를 바꾸면 다음 호출부터 바로 따른다 (단위 테스트가 이걸로 확인한다).
// 기본값과 읽는 규칙(|| 와 ?? 의 차이 포함)은 예전에 각 파일에서 불러올 때 읽던 것과 같다. 이 파일은 다른 lib 파일을 불러오지 않는다.

import os from "node:os";
import path from "node:path";

// ---------- ~/.tensei 아래 경로 ----------

// 이 PC의 tensei 폴더. 테스트는 TENSEI_HOME 으로 임시 폴더를 쓴다.
export const tenseiHome = () => process.env.TENSEI_HOME || path.join(os.homedir(), ".tensei");

const inHome = (...p) => path.join(tenseiHome(), ...p);

export const configPath = () => inHome("config.json");
export const keyPath = () => inHome("key");
// 키 교체 중인 새 키. 표식을 바꾼 뒤 이 PC의 키로 옮기기 전에 끊기면 다음 실행 때 마저 옮긴다.
export const keyPendingPath = () => inHome("key.pending");
// 키 교체 전의 키. 교체 도중 예전 위치에 늦게 올라온 기록을 꺼내야 할 때만 쓴다.
export const keyPrevPath = () => inHome("key.prev");
export const statePath = () => inHome("state.json");
export const tokensPath = () => inHome("tokens.json");
export const schedulePath = () => inHome("schedule.json");
export const excludedPath = () => inHome("excluded.json");
export const logPath = () => inHome("logs", "upload.log");
// 올릴 세션 대기열 (queue/<세션 ID>.json)
export const queueDir = () => inHome("queue");
export const uploadsDir = () => inHome("uploads");
export const locksDir = () => inHome("locks");

// 이 PC의 Claude Code 폴더 (대화 기록이 있는 곳). 테스트는 TENSEI_CLAUDE_HOME 으로 임시 폴더를 쓴다.
export const claudeHome = () => process.env.TENSEI_CLAUDE_HOME || path.join(os.homedir(), ".claude");

// ---------- 시계와 기준값 ----------

// 자동 백업 일정용 시계를 앞으로 돌리는 양(ms). 테스트가 몇 시간을 기다리지 않고 간격을 확인한다.
export const clockOffsetMs = () => Number(process.env.TENSEI_CLOCK_OFFSET_MS) || 0;

// 훅이 업로드를 기다려 주는 시간. "0" 도 그대로 쓴다 (??).
export const hookWaitMs = () => Number(process.env.TENSEI_HOOK_WAIT_MS ?? 1500);

// 저장소마다 커밋과 커밋 사이 최소 간격. "0" 이면 간격 없음 (??).
export const minCommitGapMs = () => Number(process.env.TENSEI_MIN_COMMIT_GAP_MS ?? 60 * 1000);

// 예약 프로세스가 시각을 다시 보는 간격 (??).
export const deferredPollMs = () => Number(process.env.TENSEI_DEFERRED_POLL_MS ?? 60 * 1000);

// GitLab 이 중간 커밋을 나누는 크기. 0·숫자가 아니면 기본값 (||).
export const batchBytes = () => Number(process.env.TENSEI_BATCH_BYTES) || 4 * 1024 * 1024;

// GitHub 커밋 하나에 넣는 새 파일 수 (||).
export const commitFiles = () => Number(process.env.TENSEI_COMMIT_FILES) || 100;

// 처음 올릴 때 미리 알리는 큰 세션의 크기 (||).
export const largeBytes = () => Number(process.env.TENSEI_LARGE_BYTES) || 50 * 1024 * 1024;

// ---------- GitHub / GitLab API 주소 ----------

export const DEFAULT_GITLAB_HOST = "gitlab.com";

// api: 따로 받은 주소가 있으면 그것을 쓴다. 없으면 TENSEI_GITHUB_API (테스트의 가짜 GitHub), 없으면 api.github.com. 끝의 '/' 하나는 뺀다.
/** @param {string | null} [api] */
export const githubApi = (api) => (api || process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");

// GitLab: 따로 받은 주소, TENSEI_GITLAB_API, 아니면 그 서버(host, 없으면 gitlab.com)의 /api/v4.
/**
 * @param {string | null} [host]
 * @param {string | null} [api]
 */
export const gitlabApi = (host, api) => (api || process.env.TENSEI_GITLAB_API || `https://${host || DEFAULT_GITLAB_HOST}/api/v4`).replace(/\/$/, "");
