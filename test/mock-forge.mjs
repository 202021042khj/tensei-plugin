// 테스트용 가짜 GitHub / GitLab API. tensei 가 쓰는 엔드포인트만 흉내 낸다.
import http from "node:http";
import crypto from "node:crypto";

export function startMockForge() {
  const repos = new Map(); // "owner/name" → { private, files: Map<path, Buffer> }
  const stats = { requests: 0, writes: 0, bytesWritten: 0 };
  const sha = (b) => crypto.createHash("sha1").update(b).digest("hex");
  const repo = (id) => repos.get(id);

  const server = http.createServer(async (req, res) => {
    stats.requests++;
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const u = new URL(req.url, "http://x");
    const send = (status, data, headers = {}) => {
      const buf = Buffer.isBuffer(data) ? data : data === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(data));
      res.writeHead(status, { "content-type": Buffer.isBuffer(data) ? "application/octet-stream" : "application/json", ...headers });
      res.end(req.method === "HEAD" ? undefined : buf);
    };
    const p = decodeURIComponent(u.pathname);

    // ----- GitHub -----
    if (p.startsWith("/gh/")) {
      if (req.headers.authorization !== "Bearer gh-token") return send(401, { message: "Bad credentials" });
      const gp = p.slice(3);
      if (gp === "/user") return send(200, { login: "me" });
      if (gp === "/user/repos" && req.method === "POST") {
        repos.set(`me/${body.name}`, { private: body.private, files: new Map() });
        return send(201, {});
      }
      let m = gp.match(/^\/repos\/([^/]+\/[^/]+)$/);
      if (m) return repo(m[1]) ? send(200, { private: repo(m[1]).private }) : send(404, { message: "Not Found" });
      m = gp.match(/^\/repos\/([^/]+\/[^/]+)\/contents\/(.*)$/);
      if (m) {
        const r = repo(m[1]);
        if (!r) return send(404, {});
        const key = m[2];
        if (req.method === "GET") {
          if (r.files.has(key)) {
            const f = r.files.get(key);
            if (req.headers.accept === "application/vnd.github.raw+json") return send(200, f);
            return send(200, { type: "file", name: key.split("/").pop(), sha: sha(f) });
          }
          const kids = new Set();
          for (const k of r.files.keys()) if (k.startsWith(key + "/")) kids.add(k.slice(key.length + 1).split("/")[0]);
          return kids.size ? send(200, [...kids].map((name) => ({ name }))) : send(404, {});
        }
        if (req.method === "PUT") {
          const cur = r.files.get(key);
          if (cur && body.sha !== sha(cur)) return send(cur && !body.sha ? 422 : 409, { message: "sha mismatch" });
          const buf = Buffer.from(body.content, "base64");
          r.files.set(key, buf);
          stats.writes++;
          stats.bytesWritten += buf.length;
          return send(cur ? 200 : 201, {});
        }
        if (req.method === "DELETE") {
          r.files.delete(key);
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
        repos.set(`me/${body.path}`, { private: body.visibility === "private", files: new Map() });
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
          return send(200, {});
        }
        if (req.method === "DELETE") {
          r.files.delete(key);
          return send(204);
        }
      }
      m = gp.match(/^\/projects\/([^/]+\/[^/]+)\/repository\/tree$/);
      if (m) {
        const r = repo(m[1]);
        const dir = u.searchParams.get("path");
        const kids = new Set();
        for (const k of r.files.keys()) if (k.startsWith(dir + "/")) kids.add(k.slice(dir.length + 1).split("/")[0]);
        if (!kids.size) return send(404, {});
        const all = [...kids].map((name) => ({ name }));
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
      resolve({ base: `http://127.0.0.1:${port}`, repos, stats, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
