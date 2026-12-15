// GitLab 저장소 (gitlab.com 과 회사 설치형)
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import { coded } from "../errors.mjs";
import { batchBytes, githubApi, gitlabApi } from "../env.mjs";
import { runBatch, short, SYNC_MESSAGE } from "./batch.mjs";
import { fail, failWith, http } from "./http.mjs";
import { checkHost, checkWrite, findToken } from "./tokens.mjs";

/** @typedef {import("../types.mjs").Store} Store */
/** @typedef {import("../types.mjs").BatchOptions} BatchOptions */

// ---------- GitLab (gitlab.com 과 회사 설치형) ----------

/**
 * @param {{ repo?: string | null, host?: string | null, api?: string, patient?: import("../types.mjs").OpenStoreOptions["patient"] }} opts
 * @returns {Store}
 */
export function gitlabStore({ repo, host, api, patient }) {
  if (!/^[\w.-]+(\/[\w.-]+)+$/.test(repo ?? "")) throw coded("REPO_FORMAT", "err.repoFormatGitlab", { backend: "gitlab" });
  host = checkHost(host);
  api = gitlabApi(host, api);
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

  // 여러 파일 쓰기·지우기를 commits API 로 커밋 하나에 보낸다. 반환: 커밋했으면 { sha, branch, files, removed }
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
        const made = await r.json().catch(() => ({}));
        const info = { sha: short(made?.id), branch: await getBranch(), files: actions.filter((a) => a.action !== "delete").length, removed: actions.filter((a) => a.action === "delete").length };
        for (const a of actions) {
          const i = a.file_path.lastIndexOf("/");
          const set = names.get(a.file_path.slice(0, i));
          if (set) set[a.action === "delete" ? "delete" : "add"](a.file_path.slice(i + 1));
          if (a.action === "move") {
            const j = a.previous_path.lastIndexOf("/");
            names.get(a.previous_path.slice(0, j))?.delete(a.previous_path.slice(j + 1));
          }
        }
        return info;
      }
      // 그 사이 다른 PC가 같은 파일을 만들거나 지웠다: 목록을 다시 읽고 한 번 더
      if (r.status === 400 && attempt < 2) {
        names.clear();
        continue;
      }
      await fail(r, "op.gitlabBatch");
    }
  }

  /** @type {Store} */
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
    // GitLab 이 알려 주는 저장소 크기 (statistics. 권한이 모자라면 GitLab 이 주지 않아 null)
    async size() {
      const r = await req(`${base}?statistics=true`, { headers: headers() }, "op.gitlabProject");
      if (!r.ok) await fail(r, "op.gitlabProject");
      const n = Number((await r.json()).statistics?.repository_size);
      return Number.isFinite(n) ? n : null;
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
    /** @param {BatchOptions} [opts] */
    batch({ message = SYNC_MESSAGE, onLanded, beforeCommit, onCommit, atomic = false } = {}) {
      let group = [], size = 0;
      const removes = new Map();
      const moves = [];
      const names = new Map();
      const send = async (ops, intermediate) => {
        await beforeCommit?.();
        const c = await commitActions(ops, message, names);
        for (const o of ops) if (!o.remove) onLanded?.(o.tag, {});
        if (c) onCommit?.({ ...c, intermediate });
      };
      return {
        async put(k, buf, tag) {
          // 요청 하나가 너무 커지지 않게, 이 파일을 더하면 넘칠 때 모아 둔 것을 먼저 커밋한다.
          if (!atomic && group.length && size + buf.length > batchBytes()) {
            const g = group;
            group = [];
            size = 0;
            await send(g, true);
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
          await send(ops, false);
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
    const api = githubApi();
    const { token, source } = findToken("github");
    const r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, "User-Agent": "tensei" }, signal: AbortSignal.timeout(15000) }, "op.githubUser");
    if (!r.ok) await fail(r, "op.githubUser", { source });
    return `${(await r.json()).login}/${name}`;
  }
  if (backend === "gitlab") {
    host = checkHost(host);
    const api = gitlabApi(host);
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
