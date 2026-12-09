// 저장소 어댑터. 모두 같은 모양을 가진다:
//   read(key) → Buffer | null      write(key, buf, message)      remove(key)
//   list(dir) → 바로 아래 이름들    ensure({ create }) → "exists" | "created" (create:false 면 없을 때 오류)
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
  };
}

// ---------- 공통 HTTP ----------

async function http(url, opts, what) {
  let r;
  try {
    r = await fetch(url, opts);
  } catch (e) {
    throw new Error(`${what}: 네트워크 연결 실패 (${e.cause?.code ?? e.message})`);
  }
  return r;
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

function tokenFrom(envNames, cli, args, hint) {
  for (const n of envNames) if (process.env[n]) return process.env[n];
  try {
    const t = execFileSync(cli, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10000 }).trim();
    if (t) return t;
  } catch {
    /* CLI 없음 또는 로그인 안 됨 */
  }
  throw new Error(hint);
}

const encPath = (k) => k.split("/").map(encodeURIComponent).join("/");

// ---------- GitHub ----------

export function githubStore({ repo, api }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw new Error("GitHub 저장소는 'owner/name' 형식이어야 합니다.");
  api = (api || process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
  let token;
  const headers = (accept = "application/vnd.github+json") => {
    token ??= tokenFrom(["GITHUB_TOKEN", "GH_TOKEN"], "gh", ["auth", "token"], "GitHub 토큰이 없습니다. `gh auth login` 으로 로그인하거나 GITHUB_TOKEN 을 설정하세요 (repo 권한).");
    return { Authorization: `Bearer ${token}`, Accept: accept, "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tensei" };
  };
  const url = (k) => `${api}/repos/${repo}/contents/${encPath(k)}`;

  async function meta(k) {
    const r = await http(url(k), { headers: headers() }, "GitHub 조회");
    if (r.status === 404) return null;
    if (!r.ok) await fail(r, "GitHub 조회");
    return r.json();
  }

  return {
    kind: "github",
    label: `github.com/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await http(`${api}/repos/${repo}`, { headers: headers() }, "GitHub 저장소 확인");
      if (r.ok) {
        const j = await r.json();
        if (!j.private) throw new Error(`${repo} 는 공개 저장소입니다. 대화 기록용으로는 비공개 저장소만 쓸 수 있습니다.`);
        return "exists";
      }
      if (r.status !== 404) await fail(r, "GitHub 저장소 확인");
      if (!create) throw new Error(`GitHub 저장소 ${repo} 를 찾을 수 없습니다. 이름과 로그인한 계정을 확인하세요.`);
      const [owner, name] = repo.split("/");
      const me = await http(`${api}/user`, { headers: headers() }, "GitHub 사용자 확인");
      if (!me.ok) await fail(me, "GitHub 사용자 확인");
      const login = (await me.json()).login;
      const target = owner === login ? `${api}/user/repos` : `${api}/orgs/${owner}/repos`;
      const c = await http(target, { method: "POST", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ name, private: true, description: "tensei: Claude Code session backups (encrypted)" }) }, "GitHub 저장소 만들기");
      if (!c.ok) await fail(c, "GitHub 저장소 만들기");
      return "created";
    },
    async read(k) {
      const r = await http(url(k), { headers: headers("application/vnd.github.raw+json") }, "GitHub 읽기");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "GitHub 읽기");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = `tensei: ${k}`) {
      // sha 가 어긋나면(다른 PC가 막 썼다면) 다시 읽고 재시도한다.
      for (let attempt = 0; attempt < 3; attempt++) {
        const m = await meta(k);
        const body = { message, content: buf.toString("base64"), ...(m?.sha ? { sha: m.sha } : {}) };
        const r = await http(url(k), { method: "PUT", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify(body) }, "GitHub 쓰기");
        if (r.ok) return;
        if ((r.status === 409 || r.status === 422) && attempt < 2) continue;
        await fail(r, "GitHub 쓰기");
      }
    },
    async remove(k, message = `tensei: remove ${k}`) {
      const m = await meta(k);
      if (!m?.sha) return;
      const r = await http(url(k), { method: "DELETE", headers: { ...headers(), "Content-Type": "application/json" }, body: JSON.stringify({ message, sha: m.sha }) }, "GitHub 지우기");
      if (!r.ok && r.status !== 404) await fail(r, "GitHub 지우기");
    },
    async list(dir) {
      const m = await meta(dir);
      return Array.isArray(m) ? m.map((e) => e.name) : [];
    },
  };
}

// ---------- GitLab (gitlab.com 과 회사 설치형) ----------

export function gitlabStore({ repo, host, api }) {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repo ?? "")) throw new Error("GitLab 저장소는 'group/name' 형식이어야 합니다.");
  api = (api || process.env.TENSEI_GITLAB_API || `https://${host || "gitlab.com"}/api/v4`).replace(/\/$/, "");
  let token;
  const headers = (json) => {
    token ??= tokenFrom(["GITLAB_TOKEN"], "glab", ["auth", "token"], "GitLab 토큰이 없습니다. GITLAB_TOKEN 에 api 권한 개인 액세스 토큰을 설정하세요.");
    return { "PRIVATE-TOKEN": token, ...(json ? { "Content-Type": "application/json" } : {}) };
  };
  const base = `${api}/projects/${encodeURIComponent(repo)}`;
  let branch;
  async function getBranch() {
    if (branch) return branch;
    const r = await http(base, { headers: headers() }, "GitLab 프로젝트 확인");
    if (!r.ok) await fail(r, "GitLab 프로젝트 확인");
    branch = (await r.json()).default_branch || "main";
    return branch;
  }
  const fileUrl = (k) => `${base}/repository/files/${encodeURIComponent(k)}`;

  async function exists(k) {
    const r = await http(`${fileUrl(k)}?ref=${encodeURIComponent(await getBranch())}`, { method: "HEAD", headers: headers() }, "GitLab 조회");
    return r.ok;
  }

  return {
    kind: "gitlab",
    label: `${new URL(api).host}/${repo}`,
    async ensure({ create = true } = {}) {
      const r = await http(base, { headers: headers() }, "GitLab 프로젝트 확인");
      if (r.ok) {
        const j = await r.json();
        if (j.visibility !== "private") throw new Error(`${repo} 는 비공개(private)가 아닙니다. 대화 기록용으로는 비공개 프로젝트만 쓸 수 있습니다.`);
        return "exists";
      }
      if (r.status !== 404) await fail(r, "GitLab 프로젝트 확인");
      if (!create) throw new Error(`GitLab 프로젝트 ${repo} 를 찾을 수 없습니다. 이름과 주소, 토큰을 확인하세요.`);
      const name = repo.split("/").pop();
      const c = await http(`${api}/projects`, { method: "POST", headers: headers(true), body: JSON.stringify({ name, path: name, visibility: "private", description: "tensei: Claude Code session backups (encrypted)" }) }, "GitLab 프로젝트 만들기");
      if (!c.ok) await fail(c, "GitLab 프로젝트 만들기 (그룹 아래라면 먼저 직접 만들어 두세요)");
      return "created";
    },
    async read(k) {
      const r = await http(`${fileUrl(k)}/raw?ref=${encodeURIComponent(await getBranch())}`, { headers: headers() }, "GitLab 읽기");
      if (r.status === 404) return null;
      if (!r.ok) await fail(r, "GitLab 읽기");
      return Buffer.from(await r.arrayBuffer());
    },
    async write(k, buf, message = `tensei: ${k}`) {
      const body = JSON.stringify({ branch: await getBranch(), content: buf.toString("base64"), encoding: "base64", commit_message: message });
      let method = (await exists(k)) ? "PUT" : "POST";
      for (let attempt = 0; attempt < 3; attempt++) {
        const r = await http(fileUrl(k), { method, headers: headers(true), body }, "GitLab 쓰기");
        if (r.ok) return;
        // 그 사이 다른 PC가 만들었거나 지웠으면 방법을 바꿔 재시도.
        if (r.status === 400 && attempt < 2) {
          method = method === "POST" ? "PUT" : "POST";
          continue;
        }
        await fail(r, "GitLab 쓰기");
      }
    },
    async remove(k, message = `tensei: remove ${k}`) {
      if (!(await exists(k))) return;
      const r = await http(fileUrl(k), { method: "DELETE", headers: headers(true), body: JSON.stringify({ branch: await getBranch(), commit_message: message }) }, "GitLab 지우기");
      if (!r.ok && r.status !== 404) await fail(r, "GitLab 지우기");
    },
    async list(dir) {
      const out = [];
      for (let page = 1; page; ) {
        const r = await http(`${base}/repository/tree?path=${encodeURIComponent(dir)}&ref=${encodeURIComponent(await getBranch())}&per_page=100&page=${page}`, { headers: headers() }, "GitLab 목록");
        if (r.status === 404) return [];
        if (!r.ok) await fail(r, "GitLab 목록");
        out.push(...(await r.json()).map((e) => e.name));
        page = Number(r.headers.get("x-next-page")) || 0;
      }
      return out;
    },
  };
}

// 'name' 만 주면 로그인한 사용자 이름을 붙여 'owner/name' 으로 만든다.
export async function resolveRepo({ backend, repo, host }) {
  if (repo?.includes("/")) return repo;
  const name = repo || "tensei-sessions";
  if (backend === "github") {
    const api = (process.env.TENSEI_GITHUB_API || "https://api.github.com").replace(/\/$/, "");
    const token = tokenFrom(["GITHUB_TOKEN", "GH_TOKEN"], "gh", ["auth", "token"], "GitHub 토큰이 없습니다. `gh auth login` 으로 로그인하거나 GITHUB_TOKEN 을 설정하세요.");
    const r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "tensei" } }, "GitHub 사용자 확인");
    if (!r.ok) await fail(r, "GitHub 사용자 확인");
    return `${(await r.json()).login}/${name}`;
  }
  if (backend === "gitlab") {
    const api = (process.env.TENSEI_GITLAB_API || `https://${host || "gitlab.com"}/api/v4`).replace(/\/$/, "");
    const token = tokenFrom(["GITLAB_TOKEN"], "glab", ["auth", "token"], "GitLab 토큰이 없습니다. GITLAB_TOKEN 을 설정하세요.");
    const r = await http(`${api}/user`, { headers: { "PRIVATE-TOKEN": token } }, "GitLab 사용자 확인");
    if (!r.ok) await fail(r, "GitLab 사용자 확인");
    return `${(await r.json()).username}/${name}`;
  }
  return repo;
}

export function openStore(cfg) {
  switch (cfg.backend) {
    case "github":
      return githubStore(cfg);
    case "gitlab":
      return gitlabStore(cfg);
    case "folder":
      if (!cfg.store) throw new Error("folder 저장소 경로가 없습니다.");
      return folderStore(cfg);
    default:
      throw new Error("저장소가 설정되지 않았습니다. 먼저 `tensei init` 을 실행하세요.");
  }
}
