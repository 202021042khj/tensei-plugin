// 저장소 어댑터. 모두 같은 모양을 가진다:
//   read(key) → Buffer | null      write(key, buf, message)      remove(key)
//   list(dir) → 바로 아래 이름들    ensure({ create }) → "exists" | "created" (create:false 면 없을 때 오류)
//   listAll(prefix) → prefix 아래 모든 파일의 전체 경로 (하위 폴더까지, 개수 제한 없이)
//   writeBatch(ops, message) → 여러 파일 쓰기·지우기를 한 번에. ops: { path, buf, fresh? } | { path, remove: true }
//     fresh: 아직 없는 새 경로라고 알려 준다 (GitLab 이 있는지 묻지 않고 만든다).
//     GitHub·GitLab 은 묶음마다 커밋 하나로 보낸다. 파일마다 커밋하면 요청 한도(rate limit)에 금방 걸린다.
// key 는 "machines/pcA/index.json" 같은 '/' 구분 경로다.

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

// ---------- folder: Syncthing, NAS, 드라이브 폴더 ----------

export function folderStore({ store }) {
  const abs = (k) => path.join(store, ...k.split("/"));
  return {
    kind: "folder",
    label: store,
    async ensure({ create = true } = {}) {
      const existed = fs.existsSync(store);
      if (!existed && !create) throw new Error(`폴더가 없습니다: ${store}. 동기화가 끝났는지, 경로가 맞는지 확인하세요.`);
      fs.mkdirSync(store, { recursive: true });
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
      fs.mkdirSync(path.dirname(f), { recursive: true });
      // 동기화 프로그램이 반쯤 쓴 파일을 올리지 않도록 임시 파일 → rename.
      const tmp = `${f}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, f);
    },
    async remove(k) {
      fs.rmSync(abs(k), { force: true });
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
    async writeBatch(ops) {
      for (const op of ops) await (op.remove ? this.remove(op.path) : this.write(op.path, op.buf));
    },
  };
}

// 묶어 보낼 때 한 커밋의 크기. 요청 본문이 너무 커지지 않게 파일 수와 바이트로 나눈다.
const BATCH_FILES = 50;
const BATCH_BYTES = 4 * 1024 * 1024;
function* batches(ops) {
  let cur = [], size = 0;
  for (const op of ops) {
    const n = op.buf?.length ?? 0;
    if (cur.length && (cur.length >= BATCH_FILES || size + n > BATCH_BYTES)) {
      yield cur;
      cur = [];
      size = 0;
    }
    cur.push(op);
    size += n;
  }
  if (cur.length) yield cur;
}

// 묶어 쓰기를 못 쓰는 경우(토큰 권한, 요청 크기 등)에는 파일마다 따로 쓴다. 쓰기는 덮어쓰기, 지우기는 없으면 넘어간다.
async function oneByOne(store, ops, message) {
  for (const op of ops) await (op.remove ? store.remove(op.path, message) : store.write(op.path, op.buf, message));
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
  constructor(what, waitMs) {
    super(`${what}: 요청 한도(rate limit)에 걸렸습니다. 약 ${Math.max(1, Math.ceil(waitMs / 60000))}분 뒤 다시 시도하세요.`);
    this.code = "RATE_LIMIT";
  }
}

// patient: 키 교체처럼 오래 걸려도 되는 작업. 요청 한도에 걸리면 알려 준 시간만큼 기다렸다가 다시 보낸다.
// 그 밖(턴마다 도는 훅 등)에는 기다리지 않고 '요청 한도' 오류로 알린다 (권한 오류로 잘못 알리지 않는다).
const MAX_WAIT = 15 * 60 * 1000;
async function http(url, opts, what, patient = null) {
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(url, opts);
    } catch (e) {
      throw new Error(`${what}: 네트워크 연결 실패 (${e.cause?.code ?? e.message})`);
    }
    const wait = await rateLimitWait(r);
    if (wait === null) return r;
    if (!patient || attempt >= 6 || wait > MAX_WAIT) throw new RateLimitError(what, wait);
    patient.onWait?.(wait);
    await sleep(wait);
  }
}

async function fail(r, what) {
  let body = "";
  try {
    body = (await r.text()).slice(0, 200);
  } catch {
    /* 무시 */
  }
  if (r.status === 401 || r.status === 403) throw new Error(`${what}: 권한 없음 (${r.status}). 토큰과 권한(scope)을 확인하세요. ${body}`);
  throw new Error(`${what}: ${r.status} ${body}`);
}

// 토큰 찾는 순서. 맨 앞의 TENSEI_* 는 세션 저장소 하나에만 권한이 있는 tensei 전용 토큰을 위한 것이다.
// gh/glab 로그인 토큰은 계정의 모든 저장소에 접근할 수 있으므로 마지막에 쓴다.
const TOKENS = {
  github: {
    env: ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"],
    cli: ["gh", ["auth", "token"]],
    hint: "GitHub 토큰이 없습니다. TENSEI_GITHUB_TOKEN 에 세션 저장소 전용 토큰을 설정하거나 `gh auth login` 으로 로그인하세요.",
  },
  gitlab: {
    env: ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN"],
    cli: ["glab", ["auth", "token"]],
    hint: "GitLab 토큰이 없습니다. TENSEI_GITLAB_TOKEN 에 세션 프로젝트 전용 토큰을 설정하거나 GITLAB_TOKEN 을 설정하세요.",
  },
};

// 반환: { token, source }. source 는 토큰을 어디서 얻었는지(환경 변수 이름 또는 CLI)일 뿐 토큰 값이 아니다.
function findToken(backend) {
  const t = TOKENS[backend];
  for (const n of t.env) if (process.env[n]) return { token: process.env[n], source: n };
  const [cli, args] = t.cli;
  try {
    const token = execFileSync(cli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
    if (token) return { token, source: `${cli} ${args.join(" ")}` };
  } catch {
    /* CLI 없음 또는 로그인 안 됨 */
  }
  throw new Error(t.hint);
}

// 상태 화면용: 토큰을 어디서 얻는지만 알려 준다 (토큰 값은 돌려주지 않는다).
// dedicated: tensei 전용 변수(TENSEI_*)를 쓰는지. 아니면 계정 전체 권한일 수 있다.
export function tokenSource(backend) {
  if (!TOKENS[backend]) return null;
  try {
    const { source } = findToken(backend);
    return { source, dedicated: source.startsWith("TENSEI_") };
  } catch {
    return { source: null, dedicated: false };
  }
}

// 커밋 메시지 기본값. 파일 경로(컴퓨터 이름·세션 ID)를 넣지 않는다.
const SYNC_MESSAGE = "tensei: sync";

const encPath = (k) => k.split("/").map(encodeURIComponent).join("/");

// ---------- GitHub ----------

export function githubStore({ repo, api, patient }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("GitHub 저장소는 'owner/name' 형식이어야 합니다.");
  api = (api || process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
  // GitHub Enterprise 는 .../api/v3 → .../api/graphql, github.com 은 api.github.com/graphql
  const graphql = /\/api\/v3$/.test(api) ? api.replace(/\/v3$/, "/graphql") : `${api}/graphql`;
  let token;
  const headers = (accept = "application/vnd.github+json") => {
    token ??= findToken("github").token;
    return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tensei" };
  };
  const url = (k) => `${api}/repos/${repo}/contents/${encPath(k)}`;
  const req = (u, opts, what) => http(u, opts, what, patient);

  async function meta(k) {
    const r = await req(url(k), { headers: headers() }, "GitHub 조회");
    if (r.status === 404) return null;
    if (!r.ok) await fail(r, "GitHub 조회");
    return r.json();
  }

  let branch;
  async function defaultBranch() {
    if (branch) return branch;
    const r = await req(`${api}/repos/${repo}`, { headers: headers() }, "GitHub 저장소 확인");
    if (!r.ok) await fail(r, "GitHub 저장소 확인");
    branch = (await r.json()).default_branch || "main";
    return branch;
  }

  // 기본 브랜치의 마지막 커밋. 빈 저장소면 null.
  async function headOid() {
    const r = await req(`${api}/repos/${repo}/git/ref/heads/${encodeURIComponent(await defaultBranch())}`, { headers: headers() }, "GitHub 브랜치 확인");
    if (r.status === 404 || r.status === 409) return null;
    if (!r.ok) await fail(r, "GitHub 브랜치 확인");
    return (await r.json()).object?.sha ?? null;
  }

  const COMMIT = "mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }";

  // 한 묶음을 GraphQL createCommitOnBranch 로 커밋 하나에 보낸다 (내용은 base64 라 암호문도 그대로 간다).
  // 반환: true = 됨, false = 이 방법을 못 씀 (파일마다 쓰기로 바꾼다)
  async function commitGroup(group, message) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const head = await headOid();
      if (!head) return false; // 빈 저장소: 첫 커밋은 contents API 로
      const input = {
        branch: { repositoryNameWithOwner: repo, branchName: await defaultBranch() },
        message: { headline: message },
        expectedHeadOid: head,
        fileChanges: {
          additions: group.filter((o) => !o.remove).map((o) => ({ path: o.path, contents: o.buf.toString("base64") })),
          deletions: group.filter((o) => o.remove).map((o) => ({ path: o.path })),
        },
      };
      const r = await req(graphql, { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ query: COMMIT, variables: { input } }) }, "GitHub 묶어 쓰기");
      if (r.status === 401) await fail(r, "GitHub 묶어 쓰기");
      if (!r.ok) return false;
      const j = await r.json();
      if (!j.errors?.length) return true;
      // 그 사이 다른 PC가 커밋했다: 브랜치 끝을 다시 읽고 재시도
      if (j.errors.some((e) => e.type === "STALE_DATA" || /expected branch to point to/i.test(e.message ?? ""))) continue;
      if (j.errors.some((e) => e.type === "RATE_LIMITED")) {
        if (!patient) throw new RateLimitError("GitHub 묶어 쓰기", 60000);
        patient.onWait?.(60000);
        await sleep(60000);
        continue;
      }
      return false;
    }
    return false;
  }

  const store = {
    kind: "github",
    label: `github.com/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await req(`${api}/repos/${repo}`, { headers: headers() }, "GitHub 저장소 확인");
      if (r.ok) {
        const j = await r.json();
        if (!j.private) throw new Error(`${repo} 는 공개 저장소입니다. 대화 기록용으로는 비공개 저장소만 쓸 수 있습니다.`);
        return "exists";
      }
      if (r.status !== 404) await fail(r, "GitHub 저장소 확인");
      if (!create) throw new Error(`GitHub 저장소 ${repo} 를 찾을 수 없습니다. 이름과 로그인한 계정을 확인하세요.`);
      const [owner, name] = repo.split("/");
      const me = await req(`${api}/user`, { headers: headers() }, "GitHub 사용자 확인");
      if (!me.ok) await fail(me, "GitHub 사용자 확인");
      const login = (await me.json()).login;
      const target = owner === login ? `${api}/user/repos` : `${api}/orgs/${owner}/repos`;
      const c = await req(target, { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ name, private: true, description: "tensei: Claude Code session backups (encrypted)" }) }, "GitHub 저장소 만들기");
      if (!c.ok) await fail(c, "GitHub 저장소 만들기");
      return "created";
    },
    async read(k) {
      // contents API 는 일부 바이너리(암호화 파일)를 UTF-16 텍스트로 잘못 보고 UTF-8 로 바꿔 돌려준다.
      // 그래서 contents 로는 sha 만 얻고, 내용은 바꾸지 않고 주는 git blob 으로 읽는다.
      const m = await meta(k);
      if (!m || Array.isArray(m) || m.type !== "file") return null;
      const r = await req(`${api}/repos/${repo}/git/blobs/${m.sha}`, { headers: headers("application/vnd.github.raw+json") }, "GitHub 읽기");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "GitHub 읽기");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = SYNC_MESSAGE) {
      // sha 가 어긋나면(다른 PC가 막 썼다면) 다시 읽고 재시도한다.
      for (let attempt = 0; attempt < 3; attempt++) {
        const m = await meta(k);
        const body = { message, content: buf.toString("base64"), ...(m?.sha ? { sha: m.sha } : {}) };
        const r = await req(url(k), { method: "PUT", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify(body) }, "GitHub 쓰기");
        if (r.ok) return;
        if ((r.status === 409 || r.status === 422) && attempt < 2) continue;
        await fail(r, "GitHub 쓰기");
      }
    },
    async remove(k, message = SYNC_MESSAGE) {
      const m = await meta(k);
      if (!m?.sha) return;
      const r = await req(url(k), { method: "DELETE", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ message, sha: m.sha }) }, "GitHub 지우기");
      if (!r.ok && r.status !== 404) await fail(r, "GitHub 지우기");
    },
    // contents API 의 폴더 목록은 1,000개까지만 준다. 바로 아래 이름만 필요한 곳(컴퓨터 목록)에만 쓴다.
    async list(dir) {
      const m = await meta(dir);
      return Array.isArray(m) ? m.map((e) => e.name) : [];
    },
    // 전체 파일 목록은 git tree 를 한 번에(recursive) 읽는다. 개수 제한(1,000개)이 없다.
    async listAll(prefix) {
      const r = await req(`${api}/repos/${repo}/git/trees/${encodeURIComponent(await defaultBranch())}?recursive=1`, { headers: headers() }, "GitHub 목록");
      if (r.status === 404 || r.status === 409) return []; // 빈 저장소
      if (!r.ok) await fail(r, "GitHub 목록");
      const j = await r.json();
      if (j.truncated) throw new Error("GitHub 목록: 저장소의 파일이 너무 많아 한 번에 다 읽지 못했습니다.");
      return (j.tree ?? []).filter((e) => e.type === "blob" && e.path.startsWith(`${prefix}/`)).map((e) => e.path);
    },
    async writeBatch(ops, message = SYNC_MESSAGE) {
      for (const group of batches(ops)) if (!(await commitGroup(group, message))) await oneByOne(store, group, message);
    },
  };
  return store;
}

// ---------- GitLab (gitlab.com 과 회사 설치형) ----------

export function gitlabStore({ repo, host, api, patient }) {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repo ?? "")) throw new Error("GitLab 저장소는 'group/name' 형식이어야 합니다.");
  api = (api || process.env.TENSEI_GITLAB_API || `https://${host || "gitlab.com"}/api/v4`).replace(/\/$/, "");
  let token;
  const headers = (json) => {
    token ??= findToken("gitlab").token;
    return { "PRIVATE-TOKEN": token, ...(json ? { "Content-Type": "application/json" } : {}) };
  };
  const req = (u, opts, what) => http(u, opts, what, patient);
  const base = `${api}/projects/${encodeURIComponent(repo)}`;
  let branch;
  async function getBranch() {
    if (branch) return branch;
    const r = await req(base, { headers: headers() }, "GitLab 프로젝트 확인");
    if (!r.ok) await fail(r, "GitLab 프로젝트 확인");
    branch = (await r.json()).default_branch || "main";
    return branch;
  }
  const fileUrl = (k) => `${base}/repository/files/${encodeURIComponent(k)}`;

  async function exists(k) {
    const r = await req(`${fileUrl(k)}?ref=${encodeURIComponent(await getBranch())}`, { method: "HEAD", headers: headers() }, "GitLab 조회");
    return r.ok;
  }

  // 한 묶음을 commits API 로 커밋 하나에 보낸다. 반환: false = 이 방법을 못 씀 (파일마다 쓰기로 바꾼다)
  async function commitGroup(group, message) {
    const actions = [];
    for (const o of group) {
      if (o.remove) actions.push({ action: "delete", file_path: o.path });
      else actions.push({ action: o.fresh || !(await exists(o.path)) ? "create" : "update", file_path: o.path, content: o.buf.toString("base64"), encoding: "base64" });
    }
    const r = await req(`${base}/repository/commits`, { method: "POST", headers: headers(true), body: JSON.stringify({ branch: await getBranch(), commit_message: message, actions }) }, "GitLab 묶어 쓰기");
    if (r.status === 401) await fail(r, "GitLab 묶어 쓰기");
    return r.ok;
  }

  const store = {
    kind: "gitlab",
    label: `${new URL(api).host}/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await req(base, { headers: headers() }, "GitLab 프로젝트 확인");
      if (r.ok) {
        const j = await r.json();
        if (j.visibility !== "private") throw new Error(`${repo} 는 비공개(private)가 아닙니다. 대화 기록용으로는 비공개 프로젝트만 쓸 수 있습니다.`);
        return "exists";
      }
      if (r.status !== 404) await fail(r, "GitLab 프로젝트 확인");
      if (!create) throw new Error(`GitLab 프로젝트 ${repo} 를 찾을 수 없습니다. 이름과 주소, 토큰을 확인하세요.`);
      const name = repo.split("/").pop();
      const c = await req(`${api}/projects`, { method: "POST", headers: headers(true), body: JSON.stringify({ name, path: name, visibility: "private", description: "tensei: Claude Code session backups (encrypted)" }) }, "GitLab 프로젝트 만들기");
      if (!c.ok) await fail(c, "GitLab 프로젝트 만들기 (그룹 아래라면 먼저 직접 만들어 두세요)");
      return "created";
    },
    async read(k) {
      const r = await req(`${fileUrl(k)}/raw?ref=${encodeURIComponent(await getBranch())}`, { headers: headers() }, "GitLab 읽기");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "GitLab 읽기");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = SYNC_MESSAGE) {
      const body = JSON.stringify({ branch: await getBranch(), content: buf.toString("base64"), encoding: "base64", commit_message: message });
      let method = (await exists(k)) ? "PUT" : "POST";
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await req(fileUrl(k), { method, headers: headers(true), body }, "GitLab 쓰기");
        if (r.ok) return;
        // 그 사이 다른 PC가 만들었거나 지웠으면 방법을 바꿔 재시도.
        if (r.status === 400 && attempt < 2) {
          method = method === "POST" ? "PUT" : "POST";
          continue;
        }
        await fail(r, "GitLab 쓰기");
      }
    },
    async remove(k, message = SYNC_MESSAGE) {
      if (!(await exists(k))) return;
      const r = await req(fileUrl(k), { method: "DELETE", headers: headers(true), body: JSON.stringify({ branch: await getBranch(), commit_message: message }) }, "GitLab 지우기");
      if (!r.ok && r.status !== 404) await fail(r, "GitLab 지우기");
    },
    async list(dir) {
      return (await tree(dir, false)).map((e) => e.name);
    },
    async listAll(prefix) {
      return (await tree(prefix, true)).filter((e) => e.type === "blob").map((e) => e.path);
    },
    async writeBatch(ops, message = SYNC_MESSAGE) {
      for (const group of batches(ops)) if (!(await commitGroup(group, message))) await oneByOne(store, group, message);
    },
  };

  async function tree(dir, recursive) {
    const out = [];
    for (let page = 1; page; ) {
      const r = await req(`${base}/repository/tree?path=${encodeURIComponent(dir)}&ref=${encodeURIComponent(await getBranch())}&per_page=100&page=${page}${recursive ? "&recursive=true" : ""}`, { headers: headers() }, "GitLab 목록");
      if (r.status === 404) return [];
      if (!r.ok) await fail(r, "GitLab 목록");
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
    const { token } = findToken("github");
    const r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "tensei" } }, "GitHub 사용자 확인");
    if (!r.ok) await fail(r, "GitHub 사용자 확인");
    return `${(await r.json()).login}/${name}`;
  }
  if (backend === "gitlab") {
    const api = (process.env.TENSEI_GITLAB_API || `https://${host || "gitlab.com"}/api/v4`).replace(/\/$/, "");
    const { token } = findToken("gitlab");
    const r = await http(`${api}/user`, { headers: { "PRIVATE-TOKEN": token } }, "GitLab 사용자 확인");
    if (!r.ok) await fail(r, "GitLab 사용자 확인");
    const u = await r.json();
    // 프로젝트 액세스 토큰의 사용자는 봇이라, 그 이름으로는 프로젝트를 짐작할 수 없다.
    if (u.bot) throw new Error("프로젝트 액세스 토큰으로는 프로젝트 이름을 짐작할 수 없습니다. --repo <그룹>/<프로젝트> 로 전체 이름을 적으세요.");
    return `${u.username}/${name}`;
  }
  return repo;
}

// opts.patient: 요청 한도에 걸리면 기다렸다가 다시 보낸다 ({ onWait(ms) } 로 기다리는 걸 알릴 수 있다). 키 교체처럼 오래 걸려도 되는 작업에만 쓴다.
export function openStore(cfg, opts = {}) {
  switch (cfg.backend) {
    case "github":
      return githubStore({ ...cfg, patient: opts.patient });
    case "gitlab":
      return gitlabStore({ ...cfg, patient: opts.patient });
    case "folder":
      if (!cfg.store) throw new Error("folder 저장소 경로가 없습니다.");
      return folderStore(cfg);
    default:
      throw new Error("저장소가 설정되지 않았습니다. 먼저 `tensei init` 을 실행하세요.");
  }
}
