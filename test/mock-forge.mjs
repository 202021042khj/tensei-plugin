// 테스트용 가짜 GitHub / GitLab API. tensei 가 쓰는 엔드포인트만 흉내 낸다.
import http from "node:http";
import crypto from "node:crypto";

export function startMockForge() {
  // "owner/name" → { private, files: Map<path, Buffer>, head, blobs, trees, commits }
  //   files: 기본 브랜치 끝의 파일들 (테스트가 직접 고쳐 다른 PC의 쓰기를 흉내 내기도 한다)
  //   blobs / trees / commits: GitHub git 데이터 API 로 만든 객체. 커밋은 브랜치를 그 커밋으로 옮길 때(PATCH ref) 반영된다.
  const repos = new Map();
  // messages: 커밋 메시지 (GitHub message / GitLab commit_message). 메타데이터가 새지 않는지 확인한다.
  // commits: 브랜치에 반영된 커밋 수 (contents PUT/DELETE, git 데이터 API 커밋, GitLab 파일·커밋 API 각각 하나)
  // writes / bytesWritten: 커밋에 들어간 파일 쓰기 수와 크기. blobs: git 데이터 API 로 만든 blob 수.
  // blobSizes: git 데이터 API 로 만든 blob 마다의 크기 (조각을 다시 보냈는지 확인한다). paths: GitLab 커밋·파일 API 로 쓴 경로.
  const stats = { requests: 0, writes: 0, bytesWritten: 0, commits: 0, blobs: 0, blobSizes: [], paths: [], messages: [] };
  // limits.rateLimit: 앞으로 이 횟수만큼의 쓰기 요청을 '요청 한도 초과'로 거절한다 (retry-after: 1).
  // limits.listCap: GitHub contents API 폴더 목록을 이 개수로 자른다 (진짜 GitHub 은 1,000개).
  // limits.delayMs / delayMatch: 경로가 delayMatch(정규식, 없으면 전부)에 맞는 요청마다 이만큼 늦게 답한다 (느린 저장소).
  // limits.raceRef: 앞으로 이 횟수만큼, 브랜치를 옮기기 직전에 다른 PC가 먼저 커밋한 것처럼 만든다 (fast-forward 아님 → 422).
  // limits.fail: { match, after } — 경로가 match 에 맞는 쓰기 요청을 after 번 받아 준 다음 한 번 502 로 실패시킨다 (업로드 도중 끊김).
  const limits = { rateLimit: 0, listCap: Infinity, delayMs: 0, delayMatch: null, raceRef: 0, fail: null };
  const commit = (r) => {
    r.head = crypto.randomBytes(20).toString("hex");
    stats.commits++;
  };
  const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");
  const repo = (id) => repos.get(id);
  const newRepo = (priv) => ({ private: priv, files: new Map(), head: null, blobs: new Map(), trees: new Map(), commits: new Map() });
  // 파일 묶음을 트리 객체로 저장하고 sha 를 돌려준다.
  const saveTree = (r, files) => {
    const t = sha(JSON.stringify([...files].map(([k, v]) => [k, sha(v)]).sort()) + crypto.randomBytes(4).toString("hex"));
    r.trees.set(t, { files: new Map(files), writes: 0, bytes: 0 });
    return t;
  };

  const server = http.createServer(async (req, res) => {
    stats.requests++;
    if (limits.delayMs && (!limits.delayMatch || limits.delayMatch.test(req.url))) await new Promise((r) => setTimeout(r, limits.delayMs));
    const chunks = [];
    try {
      for await (const c of req) chunks.push(c);
    } catch {
      // 보내던 쪽이 끊겼다 (테스트가 업로드 프로세스를 죽인 경우). 아무것도 바꾸지 않는다.
      res.destroy();
      return;
    }
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    if (body?.message && req.method !== "POST") stats.messages.push(body.message);
    if (body?.commit_message) stats.messages.push(body.commit_message);
    const u = new URL(req.url, "http://x");
    const send = (status, data, headers = {}) => {
      const buf = Buffer.isBuffer(data) ? data : data === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(data));
      res.writeHead(status, { "content-type": Buffer.isBuffer(data) ? "application/octet-stream" : "application/json", ...headers });
      res.end(req.method === "HEAD" ? undefined : buf);
    };
    const p = decodeURIComponent(u.pathname);
    const isWrite = req.method !== "GET" && req.method !== "HEAD" && !/\/(user\/repos|projects)$/.test(p);
    if (isWrite && limits.fail?.match.test(p) && limits.fail.after-- <= 0) {
      limits.fail = null;
      return send(502, { message: "mock: injected failure" });
    }
    if (isWrite && limits.rateLimit > 0) {
      limits.rateLimit--;
      if (p.startsWith("/gh/")) return send(403, { message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { "retry-after": "1" });
      return send(429, { message: "Retry later" }, { "retry-after": "1" });
    }

    // ----- GitHub -----
    if (p.startsWith("/gh/")) {
      if (req.headers.authorization !== "Bearer gh-token") return send(401, { message: "Bad credentials" });
      const gp = p.slice(3);
      if (gp === "/user") return send(200, { login: "me", name: "Me Tester", html_url: "https://github.com/me", avatar_url: "https://avatars.githubusercontent.com/u/1?v=4", email: "me@example.com" });
      if (gp === "/user/repos" && req.method === "POST") {
        repos.set(`me/${body.name}`, newRepo(body.private));
        return send(201, {});
      }
      let m;
      // ----- git 데이터 API: blob → 트리 → 커밋 → 브랜치 옮기기 -----
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs$/);
      if (m && req.method === "POST") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        if (!r.head) return send(409, { message: "Git Repository is empty." });
        const buf = Buffer.from(body.content, body.encoding === "base64" ? "base64" : "utf8");
        r.blobs.set(sha(buf), buf);
        stats.blobs++;
        stats.blobSizes.push(buf.length);
        return send(201, { sha: sha(buf) });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits\/([0-9a-f]+)$/);
      if (m && req.method === "GET") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        // 브랜치 끝 커밋의 트리는 지금 파일들로 만든다 (테스트가 files 를 직접 고친 것도 들어간다).
        if (m[2] === r.head) return send(200, { sha: r.head, tree: { sha: saveTree(r, r.files) } });
        const c = r.commits.get(m[2]);
        return c ? send(200, { sha: m[2], tree: { sha: c.tree } }) : send(404, {});
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees$/);
      if (m && req.method === "POST") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        const base = body.base_tree ? r.trees.get(body.base_tree) : { files: new Map() };
        if (!base) return send(422, { message: "Invalid tree info: base_tree" });
        const files = new Map(base.files);
        let writes = 0, bytes = 0;
        for (const e of body.tree) {
          if (e.sha === null) {
            if (!files.has(e.path)) return send(422, { message: `GitRPC::BadObjectState: tree.path ${e.path} does not exist` });
            files.delete(e.path);
            continue;
          }
          const buf = r.blobs.get(e.sha) ?? [...r.files.values()].find((b) => sha(b) === e.sha);
          if (!buf) return send(422, { message: "Invalid tree info: tree.sha" });
          files.set(e.path, buf);
          writes++;
          bytes += buf.length;
        }
        const t = saveTree(r, files);
        Object.assign(r.trees.get(t), { writes, bytes });
        return send(201, { sha: t });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/commits$/);
      if (m && req.method === "POST") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        if (!r.trees.has(body.tree)) return send(422, { message: "Invalid tree" });
        const c = crypto.randomBytes(20).toString("hex");
        r.commits.set(c, { tree: body.tree, parents: body.parents ?? [], message: body.message });
        return send(201, { sha: c });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/refs\/heads\/main$/);
      if (m && req.method === "PATCH") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        const c = r.commits.get(body.sha);
        if (!c) return send(422, { message: "Object does not exist" });
        if (limits.raceRef > 0) {
          // 다른 PC가 먼저 커밋했다
          limits.raceRef--;
          r.files.set("machines/pcRace/index.json.enc", Buffer.from("race"));
          commit(r);
        }
        if (!body.force && c.parents[0] !== r.head) return send(422, { message: "Update is not a fast forward" });
        const t = r.trees.get(c.tree);
        r.files.clear();
        for (const [k, v] of t.files) r.files.set(k, v);
        r.head = body.sha;
        stats.commits++;
        stats.writes += t.writes;
        stats.bytesWritten += t.bytes;
        stats.messages.push(c.message);
        return send(200, { object: { sha: body.sha } });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)$/);
      if (m) return repo(m[1]) ? send(200, { private: repo(m[1]).private, default_branch: "main" }) : send(404, { message: "Not Found" });
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/main$/);
      if (m) {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        return r.head ? send(200, { object: { sha: r.head } }) : send(409, { message: "Git Repository is empty." });
      }
      // 트리 목록: 브랜치 이름(main)이면 지금 파일들, 트리 sha 면 그 트리. 하위 폴더까지 (recursive=1) 경로만 준다.
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\/(main|[0-9a-f]+)$/);
      if (m && req.method === "GET") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        if (!r.head) return send(409, { message: "Git Repository is empty." });
        const files = m[2] === "main" ? r.files : r.trees.get(m[2])?.files;
        if (!files) return send(404, {});
        return send(200, { truncated: false, tree: [...files.keys()].map((path) => ({ path, type: "blob" })) });
      }
      // 원본 바이트는 git blob 으로만 준다.
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/blobs\/([0-9a-f]+)$/);
      if (m) {
        const r = repo(m[1]);
        const f = r && [...r.files.values()].find((b) => sha(b) === m[2]);
        if (!f) return send(404, {});
        if (req.headers.accept === "application/vnd.github.raw+json") return send(200, f);
        return send(200, { sha: m[2], size: f.length, encoding: "base64", content: f.toString("base64") });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/(.*)$/);
      if (m) {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        const key = m[2];
        if (req.method === "GET") {
          if (r.files.has(key)) {
            const f = r.files.get(key);
            // 진짜 GitHub 의 contents API 는 일부 바이너리를 UTF-16 텍스트로 보고 UTF-8 로 바꿔 돌려준다(암호화 파일이 깨짐).
            // 여기서는 늘 그렇게 깨뜨려서, tensei 가 contents 로 파일 내용을 읽지 않는지 확인한다.
            const mangled = Buffer.from(f.swap16 && f.length % 2 === 0 ? Buffer.from(f).swap16().toString("utf16le") : f.toString("latin1"), "utf8");
            if (req.headers.accept === "application/vnd.github.raw+json") return send(200, mangled);
            return send(200, { type: "file", name: key.split("/").pop(), sha: sha(f), size: f.length, encoding: "base64", content: mangled.toString("base64") });
          }
          const kids = new Set();
          for (const k of r.files.keys()) if (k.startsWith(key + "/")) kids.add(k.slice(key.length + 1).split("/")[0]);
          return kids.size ? send(200, [...kids].slice(0, limits.listCap).map((name) => ({ name }))) : send(404, {});
        }
        if (req.method === "PUT") {
          const cur = r.files.get(key);
          if (cur && body.sha !== sha(cur)) return send(cur && !body.sha ? 422 : 409, { message: "sha mismatch" });
          const buf = Buffer.from(body.content, "base64");
          r.files.set(key, buf);
          stats.writes++;
          stats.bytesWritten += buf.length;
          commit(r);
          return send(cur ? 200 : 201, {});
        }
        if (req.method === "DELETE") {
          r.files.delete(key);
          commit(r);
          return send(200, {});
        }
      }
      return send(404, { message: `mock: no route ${req.method} ${gp}` });
    }

    // ----- GitLab -----
    if (p.startsWith("/gl/api/v4")) {
      if (req.headers["private-token"] !== "gl-token") return send(401, { message: "401 Unauthorized" });
      const gp = p.slice("/gl/api/v4".length);
      if (gp === "/user") return send(200, { username: "me", name: "Me Tester", web_url: `https://${req.headers.host}/me`, avatar_url: `https://${req.headers.host}/uploads/-/system/user/avatar/1/avatar.png`, email: "me@example.com" });
      if (gp === "/projects" && req.method === "POST") {
        repos.set(`me/${body.path}`, { private: body.visibility === "private", files: new Map(), head: null });
        return send(201, {});
      }
      let m = gp.match(/^\/projects\/([^/]+\/[^/]+)$/);
      if (m) return repo(m[1]) ? send(200, { visibility: repo(m[1]).private ? "private" : "public", default_branch: repo(m[1]).files.size ? "main" : null }) : send(404, {});
      m = gp.match(/^\/projects\/([^/]+\/[^/]+)\/repository\/files\/(.+?)(\/raw)?$/);
      if (m) {
        const r = repo(m[1]);
        const key = m[2];
        if (!r) return send(404, {});
        if (req.method === "GET" || req.method === "HEAD") return r.files.has(key) ? send(200, m[3] ? r.files.get(key) : {}) : send(404, {});
        if (req.method === "POST" || req.method === "PUT") {
          if (req.method === "POST" && r.files.has(key)) return send(400, { message: "A file with this name already exists" });
          if (req.method === "PUT" && !r.files.has(key)) return send(400, { message: "A file with this name doesn't exist" });
          const buf = Buffer.from(body.content, "base64");
          r.files.set(key, buf);
          stats.writes++;
          stats.bytesWritten += buf.length;
          commit(r);
          return send(200, {});
        }
        if (req.method === "DELETE") {
          r.files.delete(key);
          commit(r);
          return send(204);
        }
      }
      // 여러 파일을 커밋 하나로 (actions)
      m = gp.match(/^\/projects\/([^/]+\/[^/]+)\/repository\/commits$/);
      if (m && req.method === "POST") {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        for (const a of body.actions) {
          if (a.action === "create" && r.files.has(a.file_path)) return send(400, { message: "A file with this name already exists" });
          if ((a.action === "update" || a.action === "delete") && !r.files.has(a.file_path)) return send(400, { message: "A file with this name doesn't exist" });
        }
        for (const a of body.actions) {
          if (a.action === "delete") r.files.delete(a.file_path);
          else {
            const buf = Buffer.from(a.content, "base64");
            r.files.set(a.file_path, buf);
            stats.paths.push(a.file_path);
            stats.writes++;
            stats.bytesWritten += buf.length;
          }
        }
        commit(r);
        return send(201, { id: r.head });
      }
      m = gp.match(/^\/projects\/([^/]+\/[^/]+)\/repository\/tree$/);
      if (m) {
        const r = repo(m[1]);
        const dir = u.searchParams.get("path");
        const under = [...r.files.keys()].filter((k) => k.startsWith(dir + "/"));
        if (!under.length) return send(404, {});
        let all;
        if (u.searchParams.get("recursive") === "true") {
          const dirs = new Set();
          for (const k of under) {
            const parts = k.split("/");
            for (let i = dir.split("/").length + 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
          }
          all = [...[...dirs].map((path) => ({ path, name: path.split("/").pop(), type: "tree" })), ...under.map((path) => ({ path, name: path.split("/").pop(), type: "blob" }))];
        } else {
          const kids = new Map();
          for (const k of under) {
            const rest = k.slice(dir.length + 1).split("/");
            kids.set(rest[0], rest.length > 1 ? "tree" : "blob");
          }
          all = [...kids].map(([name, type]) => ({ name, path: `${dir}/${name}`, type }));
        }
        const per = Number(u.searchParams.get("per_page")), page = Number(u.searchParams.get("page"));
        const slice = all.slice((page - 1) * per, page * per);
        return send(200, slice, { "x-next-page": page * per < all.length ? String(page + 1) : "" });
      }
      return send(404, { message: `mock: no route ${req.method} ${gp}` });
    }
    send(404, {});
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ base: `http://127.0.0.1:${port}`, repos, stats, limits, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
