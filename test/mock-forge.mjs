// 테스트용 가짜 GitHub / GitLab API. tensei 가 쓰는 엔드포인트만 흉내 낸다.
import http from "node:http";
import crypto from "node:crypto";

export function startMockForge() {
  const repos = new Map(); // "owner/name" → { private, files: Map<path, Buffer> }
  // messages: 커밋 메시지 (GitHub message / GitLab commit_message). 메타데이터가 새지 않는지 확인한다.
  // commits: 커밋 수 (contents PUT/DELETE, GraphQL 커밋, GitLab 파일·커밋 API 각각 하나)
  const stats = { requests: 0, writes: 0, bytesWritten: 0, commits: 0, messages: [] };
  // limits.rateLimit: 앞으로 이 횟수만큼의 쓰기 요청을 '요청 한도 초과'로 거절한다 (retry-after: 1).
  // limits.listCap: GitHub contents API 폴더 목록을 이 개수로 자른다 (진짜 GitHub 은 1,000개).
  const limits = { rateLimit: 0, listCap: Infinity };
  const commit = (r) => {
    r.head = crypto.randomBytes(20).toString("hex");
    stats.commits++;
  };
  const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");
  const repo = (id) => repos.get(id);

  const server = http.createServer(async (req, res) => {
    stats.requests++;
    const chunks = [];
    for await (const c of req) chunks.push(c);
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
    if (isWrite && limits.rateLimit > 0) {
      limits.rateLimit--;
      if (p.startsWith("/gh/")) return send(403, { message: "You have exceeded a secondary rate limit. Please wait a few minutes before you try again." }, { "retry-after": "1" });
      return send(429, { message: "Retry later" }, { "retry-after": "1" });
    }

    // ----- GitHub -----
    if (p.startsWith("/gh/")) {
      if (req.headers.authorization !== "Bearer gh-token") return send(401, { message: "Bad credentials" });
      const gp = p.slice(3);
      if (gp === "/user") return send(200, { login: "me" });
      if (gp === "/user/repos" && req.method === "POST") {
        repos.set(`me/${body.name}`, { private: body.private, files: new Map(), head: null });
        return send(201, {});
      }
      // GraphQL createCommitOnBranch: 여러 파일을 커밋 하나로
      if (gp === "/graphql" && req.method === "POST") {
        const input = body.variables?.input;
        const r = repo(input?.branch?.repositoryNameWithOwner);
        if (!r) return send(200, { errors: [{ type: "NOT_FOUND", message: "no repo" }] });
        if (input.expectedHeadOid !== r.head) return send(200, { errors: [{ type: "STALE_DATA", message: `Expected branch to point to "${input.expectedHeadOid}" but it did not. Pull and try again!` }] });
        for (const d of input.fileChanges.deletions ?? []) if (!r.files.has(d.path)) return send(200, { errors: [{ message: `A path was requested for deletion which does not exist: ${d.path}` }] });
        for (const d of input.fileChanges.deletions ?? []) r.files.delete(d.path);
        for (const a of input.fileChanges.additions ?? []) {
          const buf = Buffer.from(a.contents, "base64");
          r.files.set(a.path, buf);
          stats.writes++;
          stats.bytesWritten += buf.length;
        }
        stats.messages.push(input.message.headline);
        commit(r);
        return send(200, { data: { createCommitOnBranch: { commit: { oid: r.head } } } });
      }
      let m = gp.match(/^\/repos\/([^/]+\/[^/]+)$/);
      if (m) return repo(m[1]) ? send(200, { private: repo(m[1]).private, default_branch: "main" }) : send(404, { message: "Not Found" });
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/ref\/heads\/main$/);
      if (m) {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        return r.head ? send(200, { object: { sha: r.head } }) : send(409, { message: "Git Repository is empty." });
      }
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/git\/trees\/main$/);
      if (m) {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        if (!r.head) return send(409, { message: "Git Repository is empty." });
        return send(200, { truncated: false, tree: [...r.files.keys()].map((path) => ({ path, type: "blob" })) });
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
      if (gp === "/user") return send(200, { username: "me" });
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
