// GitHub 저장소
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import { coded, msgError } from "../errors.mjs";
import { commitFiles, githubApi } from "../env.mjs";
import { limiter, runBatch, short, SYNC_MESSAGE } from "./batch.mjs";
import { failWith, http, sleep } from "./http.mjs";
import { checkWrite, findToken } from "./tokens.mjs";

/** @typedef {import("../types.mjs").Store} Store */
/** @typedef {import("../types.mjs").BatchOptions} BatchOptions */

const encPath = (k) => k.split("/").map(encodeURIComponent).join("/");

// ---------- GitHub ----------

/**
 * @param {{ repo?: string | null, api?: string, patient?: import("../types.mjs").OpenStoreOptions["patient"] }} opts
 * @returns {Store}
 */
export function githubStore({ repo, api, patient }) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? "")) throw coded("REPO_FORMAT", "err.repoFormatGithub", { backend: "github" });
  api = githubApi(api);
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

  // 반환: 커밋했으면 { sha, branch, files, removed }, 바꿀 것이 없으면 undefined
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
      if (u.ok) return { sha: short(csha), branch: await defaultBranch(), files: blobs.size + moved.puts.length, removed: dels.length };
      // 그 사이 다른 PC가 커밋했다 (fast-forward 가 아님): 새 끝을 바탕으로 다시
      if ((u.status === 422 || u.status === 409) && attempt < 8) {
        await sleep(200 * (attempt + 1) + Math.random() * 300);
        continue;
      }
      await fail(u, "op.githubBranchUpdate");
    }
  }

  /** @type {Store} */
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
    // GitHub 이 알려 주는 저장소 크기 (KB 단위, 몇 시간 늦게 바뀔 수 있다)
    async size() {
      const r = await req(`${api}/repos/${repo}`, { headers: headers() }, "op.githubRepo");
      if (!r.ok) await fail(r, "op.githubRepo");
      const kb = Number((await r.json()).size);
      return Number.isFinite(kb) ? kb * 1024 : null;
    },
    // ----- 이력 정리 -----
    // 기본 브랜치의 이력을 '지금 파일들을 그대로 담은, 부모 없는 커밋 하나'로 바꾼다 (force). 파일 내용은 그대로다.
    // 지난 버전의 조각, 지운 세션·PC의 옛 파일이 이력에서 빠진다. GitHub 이 실제로 공간을 비우는 것은 그 뒤 GitHub 의 정리 때다.
    // 그 사이 다른 PC가 커밋하면 그 커밋을 버리지 않도록, 브랜치를 옮기기 바로 전에 끝이 그대로인지 다시 보고 바뀌었으면 다시 한다.
    // (확인과 옮기기 사이의 아주 짧은 틈은 막을 수 없다. 그래서 다른 PC가 올리지 않을 때 하라고 안내한다.)
    // 반환: { compacted, before, after } (sha 앞 7자리). 이미 커밋 하나뿐이면 compacted: false.
    async squash(message = SYNC_MESSAGE) {
      for (let attempt = 0; attempt < 4; attempt++) {
        const head = await headOid();
        if (!head) return { compacted: false, before: null, after: null };
        const c = await req(`${api}/repos/${repo}/git/commits/${head}`, { headers: headers() }, "op.githubCommitCheck");
        if (!c.ok) await fail(c, "op.githubCommitCheck");
        const cur = await c.json();
        if (!cur.parents?.length) return { compacted: false, before: short(head), after: short(head) };
        const nc = await req(`${api}/repos/${repo}/git/commits`, { method: "POST", ...json({ message, tree: cur.tree.sha, parents: [] }) }, "op.githubCommit");
        if (!nc.ok) await fail(nc, "op.githubCommit");
        const csha = (await nc.json()).sha;
        if ((await headOid()) !== head) {
          await sleep(500 * (attempt + 1));
          continue;
        }
        const u = await req(`${api}/repos/${repo}/git/refs/heads/${encodeURIComponent(await defaultBranch())}`, { method: "PATCH", ...json({ sha: csha, force: true }) }, "op.githubBranchUpdate");
        if (!u.ok) await fail(u, "op.githubBranchUpdate");
        return { compacted: true, before: short(head), after: short(csha) };
      }
      throw coded("STORE_BUSY", "err.compactBusy");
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
    /** @param {BatchOptions} [opts] */
    batch({ message = SYNC_MESSAGE, onLanded, beforeCommit, onCommit } = {}) {
      const blobs = new Map(); // 경로 → blob sha
      const removes = new Map(); // 경로 → known
      const moves = new Map(); // 새 경로 → 예전 경로
      const lim = limiter(4);
      const jobs = [];
      let failed = null;
      return {
        async put(k, buf, tag) {
          if (failed) throw failed;
          // 파일이 많이 쌓였으면 지금까지 올린 것을 먼저 커밋한다 (지우기·옮기기는 마지막 커밋에서)
          if (blobs.size >= commitFiles()) {
            await this.flush();
            const c = await commitTree(new Map(blobs), new Map(), message, beforeCommit);
            blobs.clear();
            if (c) onCommit?.({ ...c, intermediate: true });
          }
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
          const c = await commitTree(blobs, removes, message, beforeCommit, moves);
          if (c) onCommit?.({ ...c, intermediate: false });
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
