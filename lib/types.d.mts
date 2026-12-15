// 타입 검사(npm run typecheck)에만 쓰는 공통 모양. 실행에는 쓰이지 않는다 (런타임 파일이 아니다).
// .mjs 파일에서는 JSDoc 으로 가져다 쓴다: /** @param {import("../types.mjs").Store} store */
// 모양을 바꾸려면 실제 코드(어댑터·저장 파일 형식)를 먼저 보고 맞춘다. 여기 적은 것은 설명이지 약속이 아니다.

// ---------- 오류 ----------

/** coded()/msgError()/withMsg() 가 만드는 오류 (lib/errors.mjs). */
export interface TenseiError extends Error {
  /** 고정 오류 코드 (예: "NOT_CONFIGURED"). 대시보드가 문구를 찾는 열쇠. */
  code?: string;
  /** 대시보드로 보내는 문구 값 */
  params?: Record<string, any>;
  /** 다른 언어로 다시 만들 수 있게 남긴 문구 열쇠와 값 */
  msg?: { key: string; params: Record<string, any> };
}

// ---------- 저장소 어댑터 (lib/stores/*.mjs) ----------

/** batch()/writeBatch() 의 한 동작: 쓰기 또는 지우기 */
export interface StoreOp {
  path: string;
  /** 쓸 내용 (지우기면 없음) */
  buf?: Buffer | Uint8Array;
  remove?: boolean;
  /** 있는 줄 아는 파일 (있는지 확인하지 않고 지운다) */
  known?: boolean;
}

/** 커밋이 저장소에 들어갈 때마다 onCommit 에 오는 값 (폴더는 부르지 않는다) */
export interface CommitInfo {
  /** 앞 7자리 */
  sha: string;
  branch?: string | null;
  files: number;
  removed: number;
  intermediate: boolean;
}

/** 올라간 파일의 정보 (GitHub 은 blob sha) */
export interface LandedInfo {
  blob?: string;
}

export interface BatchOptions {
  message?: string;
  onLanded?: (tag: any, info: LandedInfo) => void;
  beforeCommit?: () => any;
  onCommit?: (c: CommitInfo) => void;
  /** GitLab 도 중간에 나눠 커밋하지 않는다 */
  atomic?: boolean;
}

/** store.batch() 가 돌려주는 묶음 */
export interface Batch {
  put(path: string, buf: Buffer | Uint8Array, tag?: any): Promise<void>;
  reuse(path: string, info?: LandedInfo): void;
  remove(path: string, opts?: { known?: boolean }): void;
  move(from: string, to: string): Promise<void>;
  flush(): Promise<void>;
  commit(): Promise<void>;
}

/** 저장소 어댑터. folder·github·gitlab 이 모두 같은 모양을 가진다 (lib/stores.mjs 머리말). */
export interface Store {
  kind: "folder" | "github" | "gitlab";
  /** 사람이 보는 저장소 이름 (폴더 경로, github.com/<repo>, <host>/<repo>) */
  label: string;
  ensure(opts?: { create?: boolean }): Promise<"exists" | "created">;
  read(key: string): Promise<Buffer | null>;
  write(key: string, buf: Buffer | Uint8Array | string, message?: string): Promise<void>;
  remove(key: string, message?: string): Promise<void>;
  list(dir: string): Promise<string[]>;
  listAll(prefix: string): Promise<string[]>;
  batch(opts?: BatchOptions): Batch;
  writeBatch(ops: StoreOp[], message?: string): Promise<void>;
  /** 저장소 크기(바이트). 알 수 없으면 null */
  size(): Promise<number | null>;
  /** (GitHub 만) 이력을 커밋 하나로 */
  squash?(message?: string): Promise<any>;
  /** (GitHub·GitLab) 쓸 권한 확인 */
  checkWrite?(): Promise<any>;
}

/** openStore() 가 읽는 설정 부분 (Config 전체를 넘겨도 된다) */
export interface StoreConfig {
  backend?: Backend | string | null;
  store?: string | null;
  repo?: string | null;
  host?: string | null;
  api?: string;
  [k: string]: any;
}

export interface OpenStoreOptions {
  /** 요청 한도에 걸리면 기다렸다가 다시 보낸다 */
  patient?: boolean | { maxWait?: number; onWait?: (ms: number) => void };
}

// ---------- 설정 (lib/core/config.mjs) ----------

export type Backend = "folder" | "github" | "gitlab";

/** loadConfig() 의 결과 */
export interface Config {
  machine: string;
  backend: Backend | string | null;
  store: string | null;
  repo: string | null;
  host: string | null;
  key: string | null;
  claudeHome: string;
  /** 자동 백업 간격(분). 0 = 끔 */
  interval: number;
  intervalAt: string | null;
  lang: "ko" | "en" | "auto" | string;
  /** openStore 로 넘길 때만 붙는다 */
  api?: string;
  patient?: OpenStoreOptions["patient"];
}

// ---------- 저장소 안의 기록 ----------

/** <root>/machines/<PC>/index.json(.enc) 의 세션 하나 */
export interface SessionMeta {
  bytes?: number;
  parts?: number;
  packed?: number;
  chunkFormat?: string;
  messages?: number;
  title?: string | null;
  titleSource?: string | null;
  cwd?: string | null;
  updatedAt?: string;
  restoredFrom?: any;
  [k: string]: any;
}

/** <root>/machines/<PC>/index.json(.enc) */
export interface SessionIndex {
  sessions: Record<string, SessionMeta>;
  device?: { platform: string; home: string } | null;
  [k: string]: any;
}

/** <root>/batons/<id>.json(.enc): 지금 이 세션을 이어가는 PC */
export interface Baton {
  sessionId: string;
  holder: string;
  at: string;
  /** 바통을 넘겨준 PC */
  from?: string | null;
  /** 0.1 PC용 평문 자리표시 */
  stub?: boolean;
  [k: string]: any;
}

// ---------- 목록 (lib/core/sessions.mjs) ----------

/** listMachines() 의 PC 하나 */
export interface MachineEntry {
  machine: string;
  isThisMachine: boolean;
  /** 자동 백업 간격(분). 모르면 null */
  interval: number | null;
  platform: string | null;
  home: string | null;
  /** 이 PC 아래에 보이는 세션 수 (다른 PC로 넘어간 세션은 뺀다). 인덱스를 못 읽으면 null */
  sessions: number | null;
  /** 다른 PC로 넘어가 이 PC 아래에서 뺀 세션 수 */
  movedAway: number;
  /** 인덱스를 못 읽은 이유 */
  error?: string;
}

/** listSessions() 의 세션 하나 (인덱스의 값에 바통 정보를 붙인 것) */
export interface SessionListItem extends SessionMeta {
  sessionId: string;
  /** 지금 바통을 가진 PC (바통이 없으면 목록의 PC) */
  holder: string;
  /** 바통을 가진 다른 PC가 이미 자기 사본을 올렸다: 그 PC 이름. 목록은 이 세션을 숨긴다 (지금 사본은 그쪽에 있다) */
  movedTo?: string;
  /** 바통이 넘어온 PC (목록의 PC가 바통을 가졌고, 넘어온 PC가 목록의 PC가 아닐 때만) */
  from?: string;
}

// ---------- 로컬 파일 (~/.tensei) ----------

/** queue/<세션 ID>.json: 올릴 세션 대기열 항목 (lib/upload/queue.mjs) */
export interface QueueEntry {
  sessionId: string;
  transcriptPath: string;
  cwd: string | null;
  at: number;
  want?: "manual" | "resume" | string;
  title?: string;
  revive?: boolean;
}

/** enqueue() 에 넘기는 값 */
export interface EnqueueInput {
  sessionId: string;
  transcriptPath: string;
  cwd?: string | null;
  want?: string;
  title?: string | null;
  revive?: boolean;
}

/** runWorker()/uploadNow() 의 결과 (lib/upload/worker.mjs, lib/upload/manual.mjs) */
export interface UploadRun {
  results: { sessionId: string; result: any }[];
  /** 다른 업로드 프로세스가 돌고 있다 */
  busy?: boolean;
  /** 요청 한도로 미룬 시각 (ms) */
  deferredUntil?: number;
  /** 올릴 것이 없다 */
  nothing?: boolean;
  /** 이 기기에 Claude Code 대화 폴더가 없다 */
  noClaude?: boolean;
}

/** state.json 의 세션 하나: 마지막으로 다 올린 기록 (lib/core/state.mjs) */
export interface UploadState {
  bytes: number;
  mtimeMs: number;
  hashes?: string[];
  packed?: number;
  root?: string;
  fmt?: number | string;
  deleted?: any;
  [k: string]: any;
}

/** uploads/<세션 키 해시>.json: 올리는 중인 세션의 진행 상황 (lib/core/state.mjs) */
export interface Progress {
  root?: string;
  fmt?: number | string;
  landed?: Record<string, { h: string; blob?: string }>;
  running?: { done: number; total: number; at: number; pid: number } | null;
  last?: any;
  doneFor?: { bytes: number; mtimeMs: number; reqAt: number };
  [k: string]: any;
}
