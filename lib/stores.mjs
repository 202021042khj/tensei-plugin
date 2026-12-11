// 저장소 어댑터. 모두 같은 모양을 가진다:
//   read(key) → Buffer | null      write(key, buf, message)      remove(key)
//   list(dir) → 바로 아래 이름들    ensure({ create }) → "exists" | "created" (create:false 면 없을 때 오류)
//   listAll(prefix) → prefix 아래 모든 파일의 전체 경로 (하위 폴더까지, 개수 제한 없이)
//   batch({ message, onLanded }) → 여러 파일 쓰기·지우기를 커밋 하나로 묶는다 (아래 '묶어 쓰기')
//   writeBatch(ops, message) → batch 를 한 번에 쓰는 줄임. ops: { path, buf } | { path, remove: true, known? }
//     GitHub·GitLab 은 커밋 하나로 보낸다. 파일마다 커밋하면 요청 한도(rate limit)에 금방 걸리고 이력이 불어난다.
// key 는 "machines/pcA/index.json" 같은 '/' 구분 경로다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { coded, msgError, withMsg } from "./errors.mjs";
import { HOME, readJson, writeJson } from "./local.mjs";

// ---------- folder: Syncthing, NAS, 드라이브 폴더 ----------

// 파일 쓰기 오류를 사용자가 알아볼 수 있는 오류로 (Node 의 날 문구 대신).
const BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_WAITS = [50, 100, 200, 300, 400]; // 모두 합쳐 1초쯤 (graceful-fs 처럼)
function fsError(e, store) {
  if (["EACCES", "EPERM", "EROFS"].includes(e?.code)) return coded("FOLDER_NOT_WRITABLE", "err.folderNotWritable", { path: store });
  if (["ENOENT", "ENODEV", "EINVAL", "ENOTDIR", "EIO", "ENXIO"].includes(e?.code)) return coded("FOLDER_UNREACHABLE", "err.folderUnreachable", { path: store });
  return e;
}
// 테스트가 rename 실패(동기화 프로그램이 파일을 잡고 있는 경우)를 흉내 낼 수 있게 한 곳에 둔다.
export const folderOps = { rename: (a, b) => fs.renameSync(a, b) };

export function folderStore({ store }) {
  const abs = (k) => path.join(store, ...k.split("/"));
  return {
    kind: "folder",
    label: store,
    async ensure({ create = true } = {}) {
      let st = null;
      try {
        st = fs.statSync(store);
      } catch (e) {
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw fsError(e, store);
      }
      // 파일(오타 난 경로, OneDrive 의 자리 표시 파일 등)이면 빈 저장소처럼 보이다가 쓸 때 날 오류가 난다. 여기서 막는다.
      if (st && !st.isDirectory()) throw coded("FOLDER_NOT_DIR", "err.folderNotDir", { path: store });
      const existed = !!st;
      if (!existed) {
        if (!create) throw coded("FOLDER_NOT_FOUND", "err.folderNotFound", { path: store });
        // 마지막 한 단계만 만든다. 연결이 끊긴 NAS·외장 드라이브의 자리(/Volumes/NAS, /mnt/nas, 빠진 E:\)에
        // 로컬 폴더를 통째로 만들면 백업이 동기화되지 않은 채 이 PC에만 쌓인다.
        const parent = path.dirname(store);
        if (!fs.existsSync(parent)) {
          const root = path.dirname(parent) === parent;
          throw coded(root ? "FOLDER_UNREACHABLE" : "FOLDER_PARENT_MISSING", root ? "err.folderUnreachable" : "err.folderParentMissing", { path: store });
        }
        try {
          fs.mkdirSync(store);
        } catch (e) {
          if (e.code !== "EEXIST") throw fsError(e, store);
        }
      }
      // 쓸 수 있는지 미리 본다 (설정 도중이 아니라 여기서 알리려고). 이름에 .tmp- 가 있어 목록에는 보이지 않는다.
      const probe = path.join(store, `.tensei-probe.tmp-${process.pid}`);
      try {
        fs.writeFileSync(probe, "");
        fs.rmSync(probe, { force: true });
      } catch (e) {
        throw fsError(e, store);
      }
      return existed ? "exists" : "created";
    },
    async read(k) {
      try {
        return fs.readFileSync(abs(k));
      } catch {
        return null;
      }
    },
    async write(k, buf) {
      const f = abs(k);
      // 동기화 프로그램이 반쯤 쓴 파일을 올리지 않도록 임시 파일 → rename.
      const tmp = `${f}.tmp-${process.pid}`;
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(tmp, buf);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw fsError(e, store);
      }
      // Windows 에서 Dropbox·OneDrive·백신이 대상 파일을 잠깐 잡고 있으면 rename 이 EPERM/EBUSY 로 실패한다.
      // 잠깐씩 기다리며 다시 한다. 끝내 안 되면 임시 파일을 지운다 (동기화 폴더에 남아 모든 PC로 퍼지지 않게).
      for (let attempt = 0; ; attempt++) {
        try {
          folderOps.rename(tmp, f);
          return;
        } catch (e) {
          if (BUSY_CODES.has(e.code) && attempt < RENAME_WAITS.length) {
            await sleep(RENAME_WAITS[attempt]);
            continue;
          }
          fs.rmSync(tmp, { force: true });
          if (BUSY_CODES.has(e.code)) throw coded("FOLDER_BUSY", "err.folderBusy", { path: f });
          throw fsError(e, store);
        }
      }
    },
    async remove(k) {
      fs.rmSync(abs(k), { force: true });
      // 비게 된 폴더도 치운다 (세션·컴퓨터를 지운 뒤 빈 machines/<이름>/ 이 컴퓨터 목록에 남지 않게). Git 저장소에는 빈 폴더가 없다.
      const top = path.resolve(store) + path.sep;
      for (let d = path.dirname(abs(k)); d.startsWith(top); d = path.dirname(d)) {
        try {
          fs.rmdirSync(d); // 비어 있을 때만 지워진다
        } catch {
          break;
        }
      }
    },
    async list(dir) {
      try {
        return fs.readdirSync(abs(dir)).filter((n) => !n.includes(".tmp-"));
      } catch {
        return [];
      }
    },
    async listAll(prefix) {
      const out = [];
      const walk = (rel) => {
        let ents;
        try {
          ents = fs.readdirSync(abs(rel), { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of ents) {
          if (e.name.includes(".tmp-")) continue;
          if (e.isDirectory()) walk(`${rel}/${e.name}`);
          else if (e.isFile()) out.push(`${rel}/${e.name}`);
        }
      };
      walk(prefix);
      return out;
    },
    // 폴더는 커밋이 없다. 쓰기는 바로 하고, 지우기는 commit 때 (쓰기가 모두 끝난 뒤) 한다.
    // 쓰기가 바로 저장소에 닿으므로 beforeCommit(키 표식 확인)을 파일마다 쓰기 전에, 그리고 commit 때 한 번 더 한다.
    // 키가 바뀌었으면(KEY_CHANGED) 이 묶음이 이미 쓴 파일을 지운다. 다른 PC가 키를 바꾸고 예전 위치를 비운 뒤에
    // 예전 키(또는 암호화 없이)로 쓴 대화가 남지 않게 하려는 것이다. 위치(root)가 바뀌었으므로 진행 상황의
    // '올려 둔 조각'도 다음 실행에서 처음부터 다시 정한다.
    batch({ onLanded, beforeCommit } = {}) {
      const removes = [];
      const written = [];
      const check = async () => {
        try {
          await beforeCommit?.();
        } catch (e) {
          if (e?.code === "KEY_CHANGED") for (const k of written.splice(0)) await this.remove(k).catch(() => {});
          throw e;
        }
      };
      return {
        put: async (k, buf, tag) => {
          await check();
          await this.write(k, buf);
          written.push(k);
          onLanded?.(tag, {});
        },
        reuse() {},
        remove: (k) => void removes.push(k),
        // 옮기기: 지금 새 자리에 복사해 두고, 예전 자리는 commit 때 (다른 지우기와 함께) 지운다.
        // 그 사이 예전 파일이 없어졌거나 새 자리에 이미 파일이 있으면 STORE_CHANGED (부른 쪽이 처음부터 다시 한다).
        move: async (from, to) => {
          await check();
          const buf = await this.read(from);
          if (!buf || fs.existsSync(abs(to))) throw coded("STORE_CHANGED", "err.storeChanged");
          await this.write(to, buf);
          written.push(to);
          removes.push(from);
        },
        flush: async () => {},
        commit: async () => {
          await check();
          for (const k of removes.splice(0)) await this.remove(k);
          written.length = 0;
        },
      };
    },
    writeBatch(ops, message) {
      return runBatch(this, ops, message);
    },
  };
}

// ---------- 묶어 쓰기 ----------
//
// const b = store.batch({ message, onLanded, beforeCommit })
//   beforeCommit(): 저장소에 커밋하기 직전마다 부른다 (GitLab 은 중간 커밋 때도, GitHub 은 그 사이 다른 PC가 커밋해 다시 만들 때도).
//       던지면 그 커밋은 보내지 않는다. 백업은 여기서 키 표식이 그대로인지(올리는 사이 키가 바뀌었으면 예전 키로 쓰지 않고 멈춘다),
//       읽어 둔 인덱스·삭제 기록을 그 사이 다른 PC가 바꾸지 않았는지(바꿨으면 STORE_CHANGED 로 처음부터 다시) 확인한다.
//   await b.put(path, buf, tag)   파일 하나를 쓴다. 저장소에 올라가면(landed) onLanded(tag, info) 를 부른다.
//       GitHub: git blob 을 바로 만든다 (info.blob = blob sha). 트리·커밋은 b.commit() 때 한 번만.
//               blob 은 커밋 전에도 저장소에 남으므로, 끊겼다 다시 할 때 b.reuse 로 다시 쓸 수 있다.
//       GitLab: 모아 두었다가, 다음 파일을 더하면 BATCH_BYTES 를 넘을 때 먼저 그만큼 커밋한다 (그때 onLanded).
//               나머지는 b.commit() 때 한 커밋으로.
//       folder: 바로 쓴다.
//   b.reuse(path, info)   예전 실행에서 올려 둔 것을 이번 커밋에 넣는다 (GitHub 만 할 일이 있다)
//   b.remove(path, { known })   지우기. known 이 아니면 있는지 확인해 있는 것만 지운다.
//   await b.move(from, to)      파일을 내용 그대로 다른 이름으로 옮긴다 (PC 이름 바꾸기). 내용을 다시 올리지 않는다.
//       GitHub: commit 때 바탕 트리에서 from 의 blob 을 찾아 to 에 두고 from 을 지운다 (같은 커밋).
//       GitLab: commit 의 move 동작 하나. folder: 바로 복사하고, from 은 commit 때 지운다.
//       from 이 없거나(그 사이 지워짐) to 가 이미 있으면 STORE_CHANGED (부른 쪽이 처음부터 다시).
//   await b.flush()       예약한 쓰기가 모두 올라갈 때까지 기다린다
//   await b.commit()      남은 것을 커밋 하나로 보낸다
// store.batch({ ..., atomic: true }): GitLab 도 중간에 나눠 커밋하지 않고 모두 commit 때 커밋 하나로 보낸다
//   (작은 파일 몇 개만 쓰고 나머지는 옮기기인 PC 이름 바꾸기용. GitHub 은 늘 커밋 하나, 폴더는 커밋이 없다).

const BATCH_BYTES = Number(process.env.TENSEI_BATCH_BYTES) || 4 * 1024 * 1024;

async function runBatch(store, ops, message) {
  const b = store.batch({ message });
  for (const op of ops) {
    if (op.remove) b.remove(op.path, { known: op.known });
    else await b.put(op.path, op.buf);
  }
  await b.commit();
}

// 동시에 보내는 요청 수 제한
function limiter(n) {
  let active = 0;
  const waiting = [];
  return {
    async acquire() {
      while (active >= n) await new Promise((r) => waiting.push(r));
      active++;
    },
    release() {
      active--;
      waiting.shift()?.();
    },
  };
}

// ---------- 공통 HTTP ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 요청 한도(rate limit)에 걸린 응답이면 기다릴 시간(ms)을, 아니면 null 을 돌려준다.
// GitHub 은 403/429 에 retry-after 또는 x-ratelimit-* 헤더나 "rate limit" 메시지로, GitLab 은 429 로 알려 준다.
async function rateLimitWait(r) {
  if (r.status !== 403 && r.status !== 429) return null;
  const after = Number(r.headers.get("retry-after"));
  if (after > 0) return after * 1000;
  const reset = Number(r.headers.get("x-ratelimit-reset") || r.headers.get("ratelimit-reset"));
  if (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("ratelimit-remaining") === "0") {
    return reset ? Math.max(1000, reset * 1000 - Date.now() + 1000) : 60000;
  }
  if (r.status === 429) return 60000;
  let body = "";
  try {
    body = await r.clone().text();
  } catch {
    /* 무시 */
  }
  return /rate limit/i.test(body) ? 60000 : null;
}

export class RateLimitError extends Error {
  // what: 하던 일의 문구 열쇠 (op.*)
  constructor(what, waitMs) {
    super();
    const minutes = Math.max(1, Math.ceil(waitMs / 60000));
    withMsg(this, "err.rateLimit", { op: what, minutes });
    this.code = "RATE_LIMIT";
    this.params = { minutes };
    // 저장소가 알려 준 기다릴 시간. 백그라운드 업로드는 이만큼 이 PC의 업로드를 모두 쉬었다가 다시 한다.
    this.waitMs = waitMs;
  }
}

// patient: 키 교체·백그라운드 업로드처럼 오래 걸려도 되는 작업. 요청 한도에 걸리면 알려 준 시간만큼 기다렸다가 다시 보낸다.
//   { onWait(ms), maxWait } — maxWait(기본 15분)보다 오래 기다려야 하면 기다리지 않고 RateLimitError 로 알린다.
// 그 밖에는 기다리지 않고 '요청 한도' 오류로 알린다 (권한 오류로 잘못 알리지 않는다).
const MAX_WAIT = 15 * 60 * 1000;
async function http(url, opts, what, patient = null) {
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(url, opts);
    } catch (e) {
      throw networkError(e, url, what);
    }
    const wait = await rateLimitWait(r);
    if (wait === null) return r;
    if (!patient || attempt >= 6 || wait > (patient.maxWait ?? MAX_WAIT)) throw new RateLimitError(what, wait);
    patient.onWait?.(wait);
    await sleep(wait);
  }
}

// 네트워크 오류: 원인 코드에 맞는 안내를 붙인다.
//   사내 CA·자체 서명 인증서 → NODE_EXTRA_CA_CERTS, 주소를 못 찾음·연결 거부 → --host 철자와 VPN, 시간 초과 → "timeout".
const TLS_CODES = new Set(["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID"]);
const HOST_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);
export function networkError(e, url, what) {
  const timeout = e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError" || e?.cause?.code === "UND_ERR_CONNECT_TIMEOUT";
  const detail = timeout ? "timeout" : (e?.cause?.code ?? e?.cause?.errors?.find((x) => x?.code)?.code ?? e?.message);
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    /* 무시 */
  }
  const key = TLS_CODES.has(detail) ? "err.networkTls" : HOST_CODES.has(detail) || timeout ? "err.networkHost" : "err.network";
  return coded("NETWORK_ERROR", key, { detail }, { op: what, host });
}

// ctx: { source, host } — 어떤 토큰(환경 변수 이름·CLI, 값은 아님)을 어느 서버에 보냈는지. 401/403 문구에 붙인다.
// 401/403 의 응답 본문은 붙이지 않는다 (서버의 날 JSON 은 도움이 되지 않는다). 보호된 브랜치만 따로 알린다.
async function failWith(r, what, ctx = {}) {
  return fail(r, what, ctx);
}
export async function fail(r, what, ctx = {}) {
  let body = "";
  try {
    body = (await r.text()).slice(0, 200);
  } catch {
    /* 무시 */
  }
  if (r.status === 403 && /protected branch|not allowed to push/i.test(body)) throw coded("BRANCH_PROTECTED", "err.branchProtected", { status: r.status }, { op: what });
  if (r.status === 401 || r.status === 403) {
    const params = { status: r.status, ...(ctx.source ? { source: ctx.source } : {}), ...(ctx.host ? { host: ctx.host } : {}) };
    throw coded("AUTH_FAILED", "err.auth", params, { op: what });
  }
  throw coded("HTTP_ERROR", "err.http", { status: r.status }, { op: what, body });
}

// 토큰 찾는 순서. 맨 앞의 TENSEI_* 는 세션 저장소 하나에만 권한이 있는 tensei 전용 토큰을 위한 것이다.
// gh/glab 로그인 토큰은 계정의 모든 저장소에 접근할 수 있으므로 마지막에 쓴다.
const TOKENS = {
  github: {
    env: ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"],
    cli: ["gh", ["auth", "token"]],
    hint: "err.githubTokenMissing",
    hintLogin: "err.githubCliNotLoggedIn",
  },
  gitlab: {
    env: ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN"],
    // gitlab.com 의 토큰만 (glab 의 기본 서버가 회사 서버여도 그 토큰을 gitlab.com 에 보내지 않게)
    cli: ["glab", ["auth", "token", "--hostname", "gitlab.com"]],
    hint: "err.gitlabTokenMissing",
    hintLogin: "err.gitlabCliNotLoggedIn",
  },
};

// GitLab 서버 주소: 호스트 이름[:포트] 만 받는다. '@', '/', '?', '#' 등이 섞이면 토큰이 엉뚱한 서버로 갈 수 있다
// (예: "gitlab.com@evil.example" 은 evil.example 로 간다).
export const DEFAULT_GITLAB_HOST = "gitlab.com";
export function checkHost(host) {
  if (host === undefined || host === null || host === "") return undefined;
  if (typeof host !== "string" || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/i.test(host)) {
    throw coded("GITLAB_HOST_INVALID", "err.gitlabHostInvalid", { host: String(host).slice(0, 80) });
  }
  return host.toLowerCase();
}
const bareHost = (v) =>
  String(v ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();
export const isDefaultGitlabHost = (host) => !host || bareHost(host) === DEFAULT_GITLAB_HOST;
// 사람이 적은 서버 주소(https://, 끝의 / 포함)를 호스트 이름으로. 잘못된 주소면 GITLAB_HOST_INVALID.
export const normalizeHost = (v) => checkHost(bareHost(v) || undefined);

// gh/glab 실행. 테스트가 '설치 안 됨'·'로그인 안 됨'을 흉내 낼 수 있게 한 곳에 둔다.
export const tokenCli = {
  run: (cli, args, opts) => execFileSync(cli, args, opts),
};
// 토큰이 없어서 난 오류인지 (CLI 의 init·join 이 그 자리에서 토큰을 물어볼지 정할 때 쓴다).
export const TOKEN_MISSING_CODES = new Set(["TOKEN_MISSING", "TOKEN_CLI_NOT_LOGGED_IN", "GITLAB_TOKEN_MISSING"]);

// 반환: { token, source }. source 는 토큰을 어디서 얻었는지(환경 변수 이름 또는 CLI)일 뿐 토큰 값이 아니다.
// host: GitLab 서버. gitlab.com 이 아니면 그 서버용이라고 분명한 토큰만 쓴다:
//   TENSEI_GITLAB_TOKEN, 또는 GITLAB_HOST 가 그 서버일 때의 GITLAB_TOKEN. glab 로그인 토큰은 gitlab.com 에만 쓴다.
//   다른 사람이 준 연결 코드가 낯선 서버를 가리켜도 gitlab.com 토큰을 그쪽으로 보내지 않게 하려는 것이다.
// 대시보드에서 저장한 토큰(~/.tensei/tokens.json)이 있으면 그것이 먼저다 (source "tensei"). 저장소 종류와 서버마다 따로 둔다.
export function findToken(backend, host) {
  const t = TOKENS[backend];
  const saved = savedToken(backend, host);
  if (saved) return { token: saved, source: SAVED_SOURCE };
  const foreign = backend === "gitlab" && !isDefaultGitlabHost(host);
  const target = backend === "gitlab" ? (foreign ? bareHost(host) : DEFAULT_GITLAB_HOST) : null;
  for (const n of t.env) {
    if (!process.env[n]) continue;
    // GITLAB_TOKEN 은 GITLAB_HOST 의 서버용이다 (glab 과 같은 규칙). GITLAB_HOST 가 다른 서버면 그 토큰을 보내지 않는다.
    if (n === "GITLAB_TOKEN" && (foreign || process.env.GITLAB_HOST) && bareHost(process.env.GITLAB_HOST || DEFAULT_GITLAB_HOST) !== target) continue;
    return { token: process.env[n], source: n };
  }
  if (foreign) throw coded("GITLAB_TOKEN_MISSING", "err.gitlabTokenMissingHost", { backend, host });
  const [cli, args] = t.cli;
  // cli: "missing" (설치 안 됨) | "notLoggedIn" (설치는 됐지만 로그인 안 됨·실패)
  let state = "notLoggedIn";
  try {
    // Windows 는 실행 파일을 PATH 보다 현재 폴더에서 먼저 찾는다. 받아 둔 저장소 안에서 tensei 를 실행해도
    // 그 안에 놓인 gh.exe·glab.exe 가 실행되지 않게, 현재 폴더 검색을 끄고 홈 폴더에서 실행한다.
    const token = String(
      tokenCli.run(cli, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10000,
        cwd: os.homedir(),
        env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
      }) ?? "",
    ).trim();
    if (token) return { token, source: `${cli} ${args.join(" ")}` };
  } catch (e) {
    if (e?.code === "ENOENT") state = "missing";
  }
  const params = { backend, cli: state, ...(backend === "gitlab" ? { host: DEFAULT_GITLAB_HOST } : {}) };
  if (state === "missing") throw coded("TOKEN_MISSING", t.hint, params);
  throw coded("TOKEN_CLI_NOT_LOGGED_IN", t.hintLogin, params);
}

// 상태 화면용: 토큰을 어디서 얻는지만 알려 준다 (토큰 값은 돌려주지 않는다).
// dedicated: tensei 전용 토큰(TENSEI_* 변수, 또는 대시보드에서 저장한 것)인지. 아니면 계정 전체 권한일 수 있다.
// saved: 대시보드에서 저장한 토큰을 쓰는지. last4: 쓰는 토큰의 끝 4글자 (어느 토큰인지 알아보는 용도. 짧은 토큰은 null).
export function tokenSource(backend, host) {
  if (!TOKENS[backend]) return null;
  try {
    const { token, source } = findToken(backend, host);
    const saved = source === SAVED_SOURCE;
    return { source, dedicated: saved || source.startsWith("TENSEI_"), saved, last4: lastFour(token) };
  } catch {
    return { source: null, dedicated: false, saved: false, last4: null };
  }
}

// ---------- 대시보드에서 바꾼 토큰 (~/.tensei/tokens.json) ----------
//
// { "github": { token, savedAt }, "gitlab:gitlab.com": {...}, "gitlab:<서버>": {...} }
// 키 파일(~/.tensei/key)처럼 0o600 으로 쓴다. 이 파일 말고는 토큰을 어디에도 쓰지 않고, 로그·응답·오류 문구에도 넣지 않는다.
// 환경 변수와 gh/glab 로그인보다 먼저 쓴다 (대시보드에서 바꾼 것이 바로 적용되어야 한다).

export const SAVED_SOURCE = "tensei";
const TOKENS_PATH = path.join(HOME, "tokens.json");
const lastFour = (token) => (typeof token === "string" && token.length >= 8 ? token.slice(-4) : null);

// GitHub 은 github.com 하나. GitLab 은 서버마다 (gitlab.com 과 회사 서버의 토큰이 섞이지 않게).
export function tokenKey(backend, host) {
  if (backend !== "gitlab") return backend;
  return `gitlab:${isDefaultGitlabHost(host) ? DEFAULT_GITLAB_HOST : bareHost(host)}`;
}

function savedTokens() {
  const v = readJson(TOKENS_PATH, null);
  return v && typeof v === "object" && !Array.isArray(v) ? v : {};
}

function savedToken(backend, host) {
  const e = savedTokens()[tokenKey(backend, host)];
  return typeof e?.token === "string" && TOKEN_FORMAT.test(e.token) ? e.token : null;
}

// 헤더에 그대로 들어가므로 보이는 ASCII 만 (줄바꿈이 섞이면 fetch 의 오류 문구에 값이 실린다). 8~1024 글자.
const TOKEN_FORMAT = /^[\x21-\x7e]{8,1024}$/;

const FORGE_NAME = { github: "GitHub", gitlab: "GitLab" };

// 토큰으로 GET /user (누구의 토큰인지). 401/403 이면 TOKEN_INVALID. 요청 한도·네트워크 오류는 그대로 던진다.
async function whoAmI(backend, host, token) {
  const r =
    backend === "github"
      ? await http(`${githubApi()}/user`, { headers: githubHeaders(token), signal: AbortSignal.timeout(15000) }, "op.githubUser")
      : await http(`${gitlabApi(host)}/user`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabUser");
  if (r.status === 401 || r.status === 403) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
  if (!r.ok) await fail(r, backend === "github" ? "op.githubUser" : "op.gitlabUser");
  return r.json();
}

// 설정한 저장소에 쓸 수 있는 토큰인지. 읽기만 되는 토큰으로 바꾸면 그다음 백업부터 모두 실패하므로 저장하기 전에 막는다.
//   GitHub: GET /repos/{repo} 의 permissions.push. 저장소가 안 보이면(404) 쓸 수 없는 것이다.
//   GitLab: GET /projects/{repo} 의 권한 수준이 Developer(30) 이상이고, 토큰 범위(scope)에 api 가 있어야 한다
//     (파일 쓰기 API 가 api 범위를 요구한다). 범위를 알려 주지 않는 서버(오래된 GitLab)는 권한 수준만 본다.
const noWrite = (backend, repo) => coded("TOKEN_NO_WRITE", "err.tokenNoWrite", { backend, repo });
async function checkWrite(backend, host, repo, token) {
  if (backend === "github") {
    const r = await http(`${githubApi()}/repos/${repo}`, { headers: githubHeaders(token), signal: AbortSignal.timeout(15000) }, "op.githubRepo");
    if (r.status === 401) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
    if (r.status === 403 || r.status === 404) throw noWrite(backend, repo);
    if (!r.ok) await fail(r, "op.githubRepo");
    if ((await r.json())?.permissions?.push !== true) throw noWrite(backend, repo);
    return;
  }
  const api = gitlabApi(host);
  const r = await http(`${api}/projects/${encodeURIComponent(repo)}`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabProject");
  if (r.status === 401) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
  if (r.status === 403 || r.status === 404) throw noWrite(backend, repo);
  if (!r.ok) await fail(r, "op.gitlabProject");
  const perm = (await r.json())?.permissions ?? {};
  const level = Math.max(Number(perm.project_access?.access_level) || 0, Number(perm.group_access?.access_level) || 0);
  if (level < 30) throw noWrite(backend, repo);
  const s = await http(`${api}/personal_access_tokens/self`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabProject");
  if (!s.ok) return;
  const scopes = (await s.json())?.scopes;
  if (Array.isArray(scopes) && !scopes.includes("api")) throw noWrite(backend, repo);
}

// 대시보드의 '토큰 바꾸기' { backend, token, host? }.
// 토큰을 GitHub/GitLab 에 확인하고(누구인지), 설정한 저장소와 같은 곳의 토큰이면 그 저장소에 쓸 수 있는지도 본 뒤 저장한다.
// 확인에 실패하면 아무것도 저장하지 않는다 (쓰던 토큰이 그대로 남는다).
// 반환: { user: GET /user 응답, same: 설정한 저장소의 토큰인지, token: { source, dedicated, saved, last4 } }
export async function changeToken(cfg, body) {
  const backend = body?.backend;
  if (backend !== "github" && backend !== "gitlab") throw coded("BACKEND_INVALID", "err.tokenBackendInvalid");
  if (typeof body.token !== "string" || !body.token.trim()) throw coded("TOKEN_EMPTY", "err.tokenEmpty");
  const token = body.token.trim();
  if (!TOKEN_FORMAT.test(token)) throw coded("TOKEN_INVALID", "err.tokenMalformed", { backend, status: null });
  // GitHub 은 github.com 만 쓴다 (host 는 보지 않는다). GitLab 서버 주소는 다른 곳과 같은 규칙으로 확인한다.
  const host = backend === "gitlab" ? checkHost(body.host) : undefined;
  const user = await whoAmI(backend, host, token);
  const same = backend === cfg?.backend && tokenKey(backend, host) === tokenKey(cfg.backend, cfg.host);
  if (same && cfg.repo) await checkWrite(backend, host, cfg.repo, token);
  const all = savedTokens();
  all[tokenKey(backend, host)] = { token, savedAt: new Date().toISOString() };
  writeJson(TOKENS_PATH, all, { mode: 0o600 });
  return { user, same, token: { source: SAVED_SOURCE, dedicated: true, saved: true, last4: lastFour(token) } };
}

const githubApi = () => (process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
const gitlabApi = (host) => (process.env.TENSEI_GITLAB_API || `https://${host || DEFAULT_GITLAB_HOST}/api/v4`).replace(/\/$/, "");
const githubHeaders = (token) => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tensei" });

// 커밋 메시지 기본값. 파일 경로(컴퓨터 이름·세션 ID)를 넣지 않는다.
const SYNC_MESSAGE = "tensei: sync";

const encPath = (k) => k.split("/").map(encodeURIComponent).join("/");

// ---------- GitHub ----------

export function githubStore({ repo, api, patient }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw coded("REPO_FORMAT", "err.repoFormatGithub", { backend: "github" });
  api = (api || process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
  let token, source;
  const headers = (accept = "application/vnd.github+json") => {
    if (!token) ({ token, source } = findToken("github"));
    return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tensei" };
  };
  const url = (k) => `${api}/repos/${repo}/contents/${encPath(k)}`;
  const req = (u, opts, what) => http(u, opts, what, patient);
  const fail = (r, what) => failWith(r, what, { source });

  async function meta(k) {
    const r = await req(url(k), { headers: headers() }, "op.githubLookup");
    if (r.status === 404) return null;
    if (!r.ok) await fail(r, "op.githubLookup");
    return r.json();
  }

  let branch;
  async function defaultBranch() {
    if (branch) return branch;
    const r = await req(`${api}/repos/${repo}`, { headers: headers() }, "op.githubRepo");
    if (!r.ok) await fail(r, "op.githubRepo");
    branch = (await r.json()).default_branch || "main";
    return branch;
  }

  // 기본 브랜치의 마지막 커밋. 빈 저장소면 null.
  async function headOid() {
    const r = await req(`${api}/repos/${repo}/git/ref/heads/${encodeURIComponent(await defaultBranch())}`, { headers: headers() }, "op.githubBranch");
    if (r.status === 404 || r.status === 409) return null;
    if (!r.ok) await fail(r, "op.githubBranch");
    return (await r.json()).object?.sha ?? null;
  }

  // ----- Git Data API: 여러 파일을 커밋 하나로 -----
  // blob 을 파일마다 만들고 → 트리 하나 → 커밋 하나 → 브랜치를 그 커밋으로 (fast-forward 만).
  // 그 사이 다른 PC가 커밋해 브랜치가 앞서 있으면, 새 끝을 바탕으로 트리·커밋만 다시 만든다 (blob 은 그대로 쓴다).
  const json = (body) => ({ headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify(body) });

  // 반환: blob sha. 빈 저장소(아직 커밋이 없음)면 null — git 데이터 API 를 쓸 수 없다.
  async function createBlob(buf) {
    const r = await req(`${api}/repos/${repo}/git/blobs`, { method: "POST", ...json({ content: buf.toString("base64"), encoding: "base64" }) }, "op.githubUpload");
    if (r.status === 409) return null;
    if (!r.ok) await fail(r, "op.githubUpload");
    return (await r.json()).sha;
  }

  // paths 가운데 baseTree 에 있는 것만. 지우는 파일이 없으면 트리 만들기가 실패하기 때문이다.
  async function existing(paths, baseTree) {
    if (!paths.length) return [];
    const r = await req(`${api}/repos/${repo}/git/trees/${baseTree}?recursive=1`, { headers: headers() }, "op.githubList");
    if (!r.ok) await fail(r, "op.githubList");
    const j = await r.json();
    if (j.truncated) {
      // 너무 큰 저장소: 하나씩 확인한다.
      const out = [];
      for (const p of paths) if ((await meta(p))?.type === "file") out.push(p);
      return out;
    }
    const have = new Set((j.tree ?? []).filter((e) => e.type === "blob").map((e) => e.path));
    return paths.filter((p) => have.has(p));
  }

  // 옮기기(moves: 새 경로 → 예전 경로)를 트리 항목으로: 새 경로에는 baseTree 에 있는 예전 파일의 blob 을 그대로 두고, 예전 경로는 지운다.
  // 내용을 다시 올리지 않는다. 예전 파일이 baseTree 에 없거나 새 경로에 이미 파일이 있으면 STORE_CHANGED (부른 쪽이 처음부터 다시).
  async function moveEntries(moves, baseTree) {
    if (!moves.size) return { puts: [], dels: [] };
    const r = await req(`${api}/repos/${repo}/git/trees/${baseTree}?recursive=1`, { headers: headers() }, "op.githubList");
    if (!r.ok) await fail(r, "op.githubList");
    const j = await r.json();
    let shaOf;
    if (j.truncated) {
      // 너무 큰 저장소: 하나씩 확인한다.
      shaOf = async (p) => {
        const m = await meta(p);
        return m && !Array.isArray(m) && m.type === "file" ? m.sha : null;
      };
    } else {
      const have = new Map((j.tree ?? []).filter((e) => e.type === "blob").map((e) => [e.path, e.sha]));
      shaOf = async (p) => have.get(p) ?? null;
    }
    const puts = [], dels = [];
    for (const [to, from] of moves) {
      const sha = await shaOf(from);
      if (!sha || (await shaOf(to))) throw coded("STORE_CHANGED", "err.storeChanged");
      puts.push({ path: to, mode: "100644", type: "blob", sha });
      dels.push(from);
    }
    return { puts, dels };
  }

  // check: 시도마다(브랜치가 앞서 있어 다시 만들 때도) 커밋을 만들기 직전에 부른다 (묶어 쓰기의 beforeCommit).
  // 그 사이 다른 PC가 커밋했으면 그 커밋이 이 커밋의 바탕이 되므로, 바뀐 것(키 표식, 지운 세션 등)을 여기서 다시 확인한다.
  // moves: 새 경로 → 예전 경로 (b.move). 시도마다 그때의 바탕 트리에서 예전 파일의 blob 을 다시 찾는다.
  async function commitTree(blobs, removes, message, check, moves = new Map()) {
    if (!blobs.size && !removes.size && !moves.size) return;
    for (let attempt = 0; ; attempt++) {
      await check?.();
      const head = await headOid();
      if (!head) {
        if (!blobs.size) return;
        throw coded("GITHUB_EMPTY", "err.githubEmpty");
      }
      const c = await req(`${api}/repos/${repo}/git/commits/${head}`, { headers: headers() }, "op.githubCommitCheck");
      if (!c.ok) await fail(c, "op.githubCommitCheck");
      const baseTree = (await c.json()).tree.sha;
      const unknown = [...removes].filter(([, known]) => !known || attempt > 0).map(([p]) => p);
      const sure = attempt > 0 ? [] : [...removes].filter(([, known]) => known).map(([p]) => p);
      const moved = await moveEntries(moves, baseTree);
      const dels = [...new Set([...sure, ...(await existing(unknown, baseTree)), ...moved.dels])].filter((p) => !blobs.has(p) && !moves.has(p));
      const tree = [...[...blobs].map(([path, sha]) => ({ path, mode: "100644", type: "blob", sha })), ...moved.puts, ...dels.map((path) => ({ path, mode: "100644", type: "blob", sha: null }))];
      if (!tree.length) return;
      const t = await req(`${api}/repos/${repo}/git/trees`, { method: "POST", ...json({ base_tree: baseTree, tree }) }, "op.githubTree");
      if (!t.ok) {
        // 지울 파일을 그 사이 다른 PC가 지웠으면 한 번 더 (이번엔 하나씩 확인한다).
        if (t.status === 422 && dels.length && attempt < 2) continue;
        // 만들어 둔 blob 이 없어졌을 수 있다 (오래 묵은 blob 은 GitHub 이 치운다). 부른 쪽이 처음부터 다시 올린다.
        const e = msgError("err.githubTree", { status: t.status, body: (await t.text().catch(() => "")).slice(0, 200) });
        if (t.status === 422 || t.status === 404) e.code = "TREE_FAILED";
        throw e;
      }
      const tsha = (await t.json()).sha;
      const nc = await req(`${api}/repos/${repo}/git/commits`, { method: "POST", ...json({ message, tree: tsha, parents: [head] }) }, "op.githubCommit");
      if (!nc.ok) await fail(nc, "op.githubCommit");
      const csha = (await nc.json()).sha;
      const u = await req(`${api}/repos/${repo}/git/refs/heads/${encodeURIComponent(await defaultBranch())}`, { method: "PATCH", ...json({ sha: csha, force: false }) }, "op.githubBranchUpdate");
      if (u.ok) return;
      // 그 사이 다른 PC가 커밋했다 (fast-forward 가 아님): 새 끝을 바탕으로 다시
      if ((u.status === 422 || u.status === 409) && attempt < 8) {
        await sleep(200 * (attempt + 1) + Math.random() * 300);
        continue;
      }
      await fail(u, "op.githubBranchUpdate");
    }
  }

  const store = {
    kind: "github",
    label: `github.com/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await req(`${api}/repos/${repo}`, { headers: headers() }, "op.githubRepo");
      if (r.ok) {
        const j = await r.json();
        if (!j.private) throw coded("REPO_NOT_PRIVATE", "err.repoNotPrivateGithub", { repo });
        return "exists";
      }
      if (r.status !== 404) await fail(r, "op.githubRepo");
      if (!create) throw coded("REPO_NOT_FOUND", "err.repoNotFoundGithub", { repo });
      const [owner, name] = repo.split("/");
      const me = await req(`${api}/user`, { headers: headers() }, "op.githubUser");
      if (!me.ok) await fail(me, "op.githubUser");
      const login = (await me.json()).login;
      const target = owner === login ? `${api}/user/repos` : `${api}/orgs/${owner}/repos`;
      const c = await req(target, { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ name, private: true, description: "tensei: Claude Code session backups (encrypted)" }) }, "op.githubCreate");
      if (!c.ok) await fail(c, "op.githubCreate");
      return "created";
    },
    // 설정하면서 처음 쓰기 전에: 이 토큰으로 쓸 수 있는지 (permissions.push). 대시보드의 토큰 바꾸기와 같은 확인.
    async checkWrite() {
      headers();
      await checkWrite("github", undefined, repo, token);
    },
    async read(k) {
      // contents API 는 일부 바이너리(암호화 파일)를 UTF-16 텍스트로 잘못 보고 UTF-8 로 바꿔 돌려준다.
      // 그래서 contents 로는 sha 만 얻고, 내용은 바꾸지 않고 주는 git blob 으로 읽는다.
      const m = await meta(k);
      if (!m || Array.isArray(m) || m.type !== "file") return null;
      const r = await req(`${api}/repos/${repo}/git/blobs/${m.sha}`, { headers: headers("application/vnd.github.raw+json") }, "op.githubRead");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "op.githubRead");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = SYNC_MESSAGE) {
      // sha 가 어긋나면(다른 PC가 막 썼다면) 다시 읽고 재시도한다.
      for (let attempt = 0; attempt < 3; attempt++) {
        const m = await meta(k);
        const body = { message, content: buf.toString("base64"), ...(m?.sha ? { sha: m.sha } : {}) };
        const r = await req(url(k), { method: "PUT", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify(body) }, "op.githubWrite");
        if (r.ok) return;
        if ((r.status === 409 || r.status === 422) && attempt < 2) continue;
        await fail(r, "op.githubWrite");
      }
    },
    async remove(k, message = SYNC_MESSAGE) {
      const m = await meta(k);
      if (!m?.sha) return;
      const r = await req(url(k), { method: "DELETE", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ message, sha: m.sha }) }, "op.githubDelete");
      if (!r.ok && r.status !== 404) await fail(r, "op.githubDelete");
    },
    // contents API 의 폴더 목록은 1,000개까지만 준다. 바로 아래 이름만 필요한 곳(컴퓨터 목록)에만 쓴다.
    async list(dir) {
      const m = await meta(dir);
      return Array.isArray(m) ? m.map((e) => e.name) : [];
    },
    // 전체 파일 목록은 git tree 를 한 번에(recursive) 읽는다. 개수 제한(1,000개)이 없다.
    async listAll(prefix) {
      const r = await req(`${api}/repos/${repo}/git/trees/${encodeURIComponent(await defaultBranch())}?recursive=1`, { headers: headers() }, "op.githubList");
      if (r.status === 404 || r.status === 409) return []; // 빈 저장소
      if (!r.ok) await fail(r, "op.githubList");
      const j = await r.json();
      if (j.truncated) throw coded("GITHUB_TRUNCATED", "err.githubTruncated");
      return (j.tree ?? []).filter((e) => e.type === "blob" && e.path.startsWith(`${prefix}/`)).map((e) => e.path);
    },
    batch({ message = SYNC_MESSAGE, onLanded, beforeCommit } = {}) {
      const blobs = new Map(); // 경로 → blob sha
      const removes = new Map(); // 경로 → known
      const moves = new Map(); // 새 경로 → 예전 경로
      const lim = limiter(4);
      const jobs = [];
      let failed = null;
      return {
        async put(k, buf, tag) {
          if (failed) throw failed;
          await lim.acquire();
          if (failed) {
            lim.release();
            throw failed;
          }
          jobs.push(
            (async () => {
              try {
                const sha = await createBlob(buf);
                if (sha === null) {
                  // 빈 저장소: 첫 파일은 contents API 로 (그 커밋으로 저장소가 비지 않게 된다)
                  await store.write(k, buf, message);
                  onLanded?.(tag, {});
                  return;
                }
                blobs.set(k, sha);
                onLanded?.(tag, { blob: sha });
              } catch (e) {
                failed ??= e;
              } finally {
                lim.release();
              }
            })(),
          );
        },
        reuse(k, info) {
          if (info?.blob) blobs.set(k, info.blob);
        },
        remove(k, { known = false } = {}) {
          removes.set(k, !!known);
        },
        async move(from, to) {
          moves.set(to, from);
        },
        async flush() {
          await Promise.all(jobs);
          if (failed) throw failed;
        },
        async commit() {
          await this.flush();
          await commitTree(blobs, removes, message, beforeCommit, moves);
          blobs.clear();
          removes.clear();
          moves.clear();
        },
      };
    },
    writeBatch(ops, message = SYNC_MESSAGE) {
      return runBatch(store, ops, message);
    },
  };
  return store;
}

// ---------- GitLab (gitlab.com 과 회사 설치형) ----------

export function gitlabStore({ repo, host, api, patient }) {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repo ?? "")) throw coded("REPO_FORMAT", "err.repoFormatGitlab", { backend: "gitlab" });
  host = checkHost(host);
  api = (api || process.env.TENSEI_GITLAB_API || `https://${host || DEFAULT_GITLAB_HOST}/api/v4`).replace(/\/$/, "");
  let token, source;
  const headers = (json) => {
    if (!token) ({ token, source } = findToken("gitlab", host));
    return { "PRIVATE-TOKEN": token, ...(json ? { "Content-Type": "application/json" } : {}) };
  };
  const req = (u, opts, what) => http(u, opts, what, patient);
  // 401/403 이면 어느 토큰(출처 이름)을 어느 서버에 보냈는지 함께 알린다.
  const fail = (r, what) => failWith(r, what, { source, host: new URL(api).host });
  const base = `${api}/projects/${encodeURIComponent(repo)}`;
  let branch;
  async function getBranch() {
    if (branch) return branch;
    const r = await req(base, { headers: headers() }, "op.gitlabProject");
    if (!r.ok) await fail(r, "op.gitlabProject");
    branch = (await r.json()).default_branch || "main";
    return branch;
  }
  const fileUrl = (k) => `${base}/repository/files/${encodeURIComponent(k)}`;

  async function exists(k) {
    const r = await req(`${fileUrl(k)}?ref=${encodeURIComponent(await getBranch())}`, { method: "HEAD", headers: headers() }, "op.gitlabLookup");
    return r.ok;
  }

  // 여러 파일 쓰기·지우기를 commits API 로 커밋 하나에 보낸다.
  // GitLab 은 있는 파일엔 update, 없는 파일엔 create 를 따로 적어야 해서, 폴더마다 목록을 한 번 읽어 둔다 (names).
  // 옮기기({ path, from, move: true })는 move 동작 하나로 (내용을 보내지 않는다). 예전 파일이 없거나 새 자리에 이미 있으면 STORE_CHANGED.
  async function commitActions(ops, message, names) {
    const has = async (p) => {
      const i = p.lastIndexOf("/");
      if (i < 0) return exists(p);
      const dir = p.slice(0, i);
      if (!names.has(dir)) names.set(dir, new Set((await tree(dir, false)).map((e) => e.name)));
      return names.get(dir).has(p.slice(i + 1));
    };
    for (let attempt = 0; ; attempt++) {
      const actions = [];
      for (const o of ops) {
        if (o.remove) {
          if ((o.known && attempt === 0) || (await has(o.path))) actions.push({ action: "delete", file_path: o.path });
        } else if (o.move) {
          if (!(await has(o.from)) || (await has(o.path))) throw coded("STORE_CHANGED", "err.storeChanged");
          actions.push({ action: "move", file_path: o.path, previous_path: o.from });
        } else {
          actions.push({ action: (await has(o.path)) ? "update" : "create", file_path: o.path, content: o.buf.toString("base64"), encoding: "base64" });
        }
      }
      if (!actions.length) return;
      const r = await req(`${base}/repository/commits`, { method: "POST", headers: headers(true), body: JSON.stringify({ branch: await getBranch(), commit_message: message, actions }) }, "op.gitlabBatch");
      if (r.ok) {
        for (const a of actions) {
          const i = a.file_path.lastIndexOf("/");
          const set = names.get(a.file_path.slice(0, i));
          if (set) set[a.action === "delete" ? "delete" : "add"](a.file_path.slice(i + 1));
          if (a.action === "move") {
            const j = a.previous_path.lastIndexOf("/");
            names.get(a.previous_path.slice(0, j))?.delete(a.previous_path.slice(j + 1));
          }
        }
        return;
      }
      // 그 사이 다른 PC가 같은 파일을 만들거나 지웠다: 목록을 다시 읽고 한 번 더
      if (r.status === 400 && attempt < 2) {
        names.clear();
        continue;
      }
      await fail(r, "op.gitlabBatch");
    }
  }

  const store = {
    kind: "gitlab",
    label: `${new URL(api).host}/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await req(base, { headers: headers() }, "op.gitlabProject");
      if (r.ok) {
        const j = await r.json();
        if (j.visibility !== "private") throw coded("REPO_NOT_PRIVATE", "err.repoNotPrivateGitlab", { repo });
        return "exists";
      }
      if (r.status !== 404) await fail(r, "op.gitlabProject");
      if (!create) throw coded("REPO_NOT_FOUND", "err.repoNotFoundGitlab", { repo });
      const name = repo.split("/").pop();
      const namespace = repo.slice(0, repo.lastIndexOf("/"));
      // 어느 네임스페이스(사용자·그룹)에 만들지 분명히 한다. namespace_id 없이 만들면 GitLab 은 조용히 내 개인 네임스페이스에 만든다
      // (mygroup/tensei-sessions 를 원했는데 me/tensei-sessions 가 생기고, 그 뒤 모든 요청이 404).
      const n = await req(`${api}/namespaces/${encodeURIComponent(namespace)}`, { headers: headers(), signal: AbortSignal.timeout(15000) }, "op.gitlabProject");
      if (n.status === 404) throw coded("GITLAB_GROUP_CREATE", "err.gitlabGroupCreate", { repo, namespace });
      if (!n.ok) await fail(n, "op.gitlabProject");
      const ns = await n.json();
      const c = await req(`${api}/projects`, { method: "POST", headers: headers(true), body: JSON.stringify({ name, path: name, namespace_id: ns.id, visibility: "private", description: "tensei: Claude Code session backups (encrypted)" }) }, "op.gitlabCreate");
      if (c.status === 403 || c.status === 404) throw coded("GITLAB_GROUP_CREATE", "err.gitlabGroupCreate", { repo, namespace });
      if (!c.ok) await fail(c, "op.gitlabCreateHint");
      const made = await c.json().catch(() => ({}));
      if (made?.path_with_namespace && made.path_with_namespace.toLowerCase() !== repo.toLowerCase()) {
        throw coded("GITLAB_CREATE_MISMATCH", "err.gitlabCreateMismatch", { repo, created: String(made.path_with_namespace).slice(0, 200) });
      }
      return "created";
    },
    // 설정하면서 처음 쓰기 전에: 이 토큰으로 쓸 수 있는지 (권한 수준 Developer 이상, api 범위). 대시보드의 토큰 바꾸기와 같은 확인.
    async checkWrite() {
      headers();
      await checkWrite("gitlab", host, repo, token);
    },
    async read(k) {
      const r = await req(`${fileUrl(k)}/raw?ref=${encodeURIComponent(await getBranch())}`, { headers: headers() }, "op.gitlabRead");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "op.gitlabRead");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = SYNC_MESSAGE) {
      const body = JSON.stringify({ branch: await getBranch(), content: buf.toString("base64"), encoding: "base64", commit_message: message });
      let method = (await exists(k)) ? "PUT" : "POST";
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await req(fileUrl(k), { method, headers: headers(true), body }, "op.gitlabWrite");
        if (r.ok) return;
        // 그 사이 다른 PC가 만들었거나 지웠으면 방법을 바꿔 재시도.
        if (r.status === 400 && attempt < 2) {
          method = method === "POST" ? "PUT" : "POST";
          continue;
        }
        await fail(r, "op.gitlabWrite");
      }
    },
    async remove(k, message = SYNC_MESSAGE) {
      if (!(await exists(k))) return;
      const r = await req(fileUrl(k), { method: "DELETE", headers: headers(true), body: JSON.stringify({ branch: await getBranch(), commit_message: message }) }, "op.gitlabDelete");
      if (!r.ok && r.status !== 404) await fail(r, "op.gitlabDelete");
    },
    async list(dir) {
      return (await tree(dir, false)).map((e) => e.name);
    },
    async listAll(prefix) {
      return (await tree(prefix, true)).filter((e) => e.type === "blob").map((e) => e.path);
    },
    batch({ message = SYNC_MESSAGE, onLanded, beforeCommit, atomic = false } = {}) {
      let group = [], size = 0;
      const removes = new Map();
      const moves = [];
      const names = new Map();
      const send = async (ops) => {
        await beforeCommit?.();
        await commitActions(ops, message, names);
        for (const o of ops) if (!o.remove) onLanded?.(o.tag, {});
      };
      return {
        async put(k, buf, tag) {
          // 요청 하나가 너무 커지지 않게, 이 파일을 더하면 넘칠 때 모아 둔 것을 먼저 커밋한다.
          if (!atomic && group.length && size + buf.length > BATCH_BYTES) {
            const g = group;
            group = [];
            size = 0;
            await send(g);
          }
          group.push({ path: k, buf, tag });
          size += buf.length;
        },
        reuse() {},
        remove(k, { known = false } = {}) {
          removes.set(k, !!known);
        },
        async move(from, to) {
          moves.push({ path: to, from, move: true });
        },
        async flush() {},
        async commit() {
          const ops = [...group, ...moves, ...[...removes].filter(([p]) => !group.some((o) => o.path === p)).map(([path, known]) => ({ path, remove: true, known }))];
          group = [];
          size = 0;
          removes.clear();
          moves.length = 0;
          await send(ops);
        },
      };
    },
    writeBatch(ops, message = SYNC_MESSAGE) {
      return runBatch(store, ops, message);
    },
  };

  async function tree(dir, recursive) {
    const out = [];
    for (let page = 1; page; ) {
      const r = await req(`${base}/repository/tree?path=${encodeURIComponent(dir)}&ref=${encodeURIComponent(await getBranch())}&per_page=100&page=${page}${recursive ? "&recursive=true" : ""}`, { headers: headers() }, "op.gitlabList");
      if (r.status === 404) return [];
      if (!r.ok) await fail(r, "op.gitlabList");
      out.push(...(await r.json()));
      page = Number(r.headers.get("x-next-page")) || 0;
    }
    return out;
  }

  return store;
}

// 'name' 만 주면 로그인한 사용자 이름을 붙여 'owner/name' 으로 만든다.
export async function resolveRepo({ backend, repo, host }) {
  if (repo?.includes("/")) return repo;
  const name = repo || "tensei-sessions";
  if (backend === "github") {
    const api = (process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
    const { token, source } = findToken("github");
    const r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "tensei" }, signal: AbortSignal.timeout(15000) }, "op.githubUser");
    if (!r.ok) await fail(r, "op.githubUser", { source });
    return `${(await r.json()).login}/${name}`;
  }
  if (backend === "gitlab") {
    host = checkHost(host);
    const api = (process.env.TENSEI_GITLAB_API || `https://${host || DEFAULT_GITLAB_HOST}/api/v4`).replace(/\/$/, "");
    const { token, source } = findToken("gitlab", host);
    const r = await http(`${api}/user`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabUser");
    // 401 이면 어느 서버에 보냈는지 함께 알린다 (회사 서버의 토큰을 gitlab.com 에 보낸 경우 토큰이 틀린 것처럼 보인다)
    if (!r.ok) await fail(r, "op.gitlabUser", { source, host: new URL(api).host });
    const u = await r.json();
    // 프로젝트 액세스 토큰의 사용자는 봇이라, 그 이름으로는 프로젝트를 짐작할 수 없다.
    if (u.bot) throw coded("GITLAB_REPO_REQUIRED", "err.gitlabRepoRequired");
    return `${u.username}/${name}`;
  }
  return repo;
}

// ---------- 대시보드 상단바의 계정 (프로필 사진·이름) ----------

// 대시보드가 불러와도 되는 프로필 사진 주소의 출처. ui-server 의 CSP img-src 도 이 목록을 쓴다 (둘이 어긋나면 사진이 깨진다).
// GitLab 은 설정한 서버(사진은 그 서버의 /uploads)와 Gravatar(사진을 올리지 않은 사용자의 기본값).
export function avatarOrigins(backend, host) {
  if (backend === "github") return ["https://avatars.githubusercontent.com"];
  if (backend === "gitlab") return [gitlabSite(host), "https://secure.gravatar.com", "https://www.gravatar.com"];
  return [];
}

// GitLab 웹 주소 (프로필·사진이 있는 곳). API 주소와 같은 서버다 (TENSEI_GITLAB_API 로 바꾸면 그 서버, 저장소 이름표와 같다).
function gitlabSite(host) {
  let h = DEFAULT_GITLAB_HOST;
  try {
    h = checkHost(host) || DEFAULT_GITLAB_HOST;
  } catch {
    /* 잘못된 주소면 기본 서버 */
  }
  try {
    return `https://${new URL(process.env.TENSEI_GITLAB_API || `https://${h}/api/v4`).host}`;
  } catch {
    return `https://${h}`;
  }
}

// https 이고 허용한 출처의 주소만 돌려준다. 아니면 null (대시보드는 사진 대신 첫 글자를 보여 준다).
export function safeUrl(value, origins) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  return origins.includes(u.origin) ? u.href : null;
}

// 계정 응답(GitHub/GitLab GET /user)을 대시보드에 보낼 모양으로. 이메일 같은 다른 값은 옮기지 않는다.
// 반환: { backend, login, name, profileUrl, avatarUrl, source: "user" | "owner" }
export function accountFrom(cfg, u, source = "user") {
  const backend = cfg.backend;
  const site = backend === "gitlab" ? gitlabSite(cfg.host) : "https://github.com";
  const raw = backend === "github" ? u?.login : u?.username;
  const login = typeof raw === "string" && /^[\w.-]{1,100}$/.test(raw) ? raw : null;
  const profileUrl = safeUrl(backend === "github" ? u?.html_url : u?.web_url, [site]) ?? (login ? `${site}/${login}` : null);
  const name = typeof u?.name === "string" && u.name.trim() ? u.name.trim().slice(0, 100) : null;
  return { backend, login, name, profileUrl, avatarUrl: safeUrl(u?.avatar_url, avatarOrigins(backend, cfg.host)), source };
}

// 저장소의 계정. GET /user 는 세분화된(fine-grained) 토큰으로도 된다. 실패하면(권한·네트워크·토큰 없음)
// 저장소 주인(owner/name 의 owner)으로 대신한다: GitHub 은 사진 주소를 이름으로 만들 수 있고, GitLab 은 첫 글자만.
// 토큰은 설정한 GitHub/GitLab API 로만 보낸다. 사진은 대시보드(브라우저)가 허용한 출처에서 직접 받는다.
// 던지지 않는다. 대시보드는 이 값이 없어도 그대로 쓸 수 있어야 한다.
export async function accountInfo(cfg, { timeoutMs = 5000 } = {}) {
  if (cfg.backend !== "github" && cfg.backend !== "gitlab") return { backend: cfg.backend ?? null, login: null, name: null, profileUrl: null, avatarUrl: null, source: null };
  try {
    let r;
    if (cfg.backend === "github") {
      const api = (process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
      const { token } = findToken("github");
      r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "tensei" }, signal: AbortSignal.timeout(timeoutMs) }, "op.githubUser");
    } else {
      const host = checkHost(cfg.host);
      const api = (process.env.TENSEI_GITLAB_API || `https://${host || DEFAULT_GITLAB_HOST}/api/v4`).replace(/\/$/, "");
      const { token } = findToken("gitlab", host);
      r = await http(`${api}/user`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(timeoutMs) }, "op.gitlabUser");
    }
    if (r.ok) {
      const u = await r.json();
      // GitLab 프로젝트 액세스 토큰의 사용자는 봇이다. 사람 계정이 아니므로 저장소 주인으로 보여 준다.
      if (!u?.bot) return accountFrom(cfg, u);
    }
  } catch {
    /* 아래에서 저장소 주인으로 */
  }
  const owner = String(cfg.repo ?? "").split("/")[0];
  const guess =
    cfg.backend === "github"
      ? { login: owner, avatar_url: /^[\w-]{1,39}$/.test(owner) ? `https://avatars.githubusercontent.com/${owner}` : null }
      : { username: owner };
  return accountFrom(cfg, guess, "owner");
}

// opts.patient: 요청 한도에 걸리면 기다렸다가 다시 보낸다 ({ onWait(ms) } 로 기다리는 걸 알릴 수 있다). 키 교체처럼 오래 걸려도 되는 작업에만 쓴다.
export function openStore(cfg, opts = {}) {
  switch (cfg.backend) {
    case "github":
      return githubStore({ ...cfg, patient: opts.patient });
    case "gitlab":
      return gitlabStore({ ...cfg, patient: opts.patient });
    case "folder":
      if (!cfg.store) throw coded("NOT_CONFIGURED", "err.folderPathMissing");
      return folderStore(cfg);
    default:
      throw coded("NOT_CONFIGURED", "err.storeNotConfigured");
  }
}
