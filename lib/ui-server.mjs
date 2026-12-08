// tensei 대시보드 — 이 PC에서만 열리는 작은 웹 서버.
//
// 보안:
//   - 127.0.0.1 에만 연다 (같은 네트워크의 다른 기기에서 접속 불가).
//   - 실행마다 임의 토큰을 만들고, 모든 API 요청에 X-Tensei-Token 헤더를 요구한다.
//     다른 웹사이트가 브라우저를 이용해 이 API 를 몰래 부르는 것(CSRF)을 막는다.
//   - Host 헤더가 127.0.0.1/localhost 가 아니면 거부한다 (DNS 리바인딩 방지).

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as core from "./core.mjs";

const UI_ROOT = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "ui");
// tensei-fe 의 /dashboard 를 정적 빌드한 결과 (npm run build:dashboard). 없으면 ui/index.html 로 대신한다.
const DASHBOARD_DIR = path.join(UI_ROOT, "dashboard");
const FALLBACK_HTML = path.join(UI_ROOT, "index.html");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

const PAGE_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

// /_next/... 같은 빌드 파일. 대시보드 폴더 밖으로 나가는 경로는 거부한다.
function serveAsset(res, pathname) {
  if (!fs.existsSync(DASHBOARD_DIR)) return false;
  const file = path.normalize(path.join(DASHBOARD_DIR, decodeURIComponent(pathname)));
  if (!file.startsWith(DASHBOARD_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).pipe(res);
  return true;
}

function openInBrowser(url) {
  const [cmd, args] =
    process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

// 새 터미널 창에서 claude --resume 을 실행한다.
export function openTerminal(cwd, sessionId) {
  if (!/^[\w-]+$/.test(sessionId)) throw new Error("세션 ID 형식이 올바르지 않습니다.");
  if (!fs.existsSync(cwd)) throw new Error(`이 PC에 작업 폴더가 없습니다: ${cwd}`);
  if (process.platform === "win32") {
    const q = cwd.replace(/'/g, "''");
    spawn("powershell", ["-NoProfile", "-Command", `Start-Process cmd -WorkingDirectory '${q}' -ArgumentList '/k','claude --resume ${sessionId}'`], { detached: true, stdio: "ignore" }).unref();
  } else if (process.platform === "darwin") {
    const q = cwd.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/'/g, "'\\''");
    spawn("osascript", ["-e", `tell application "Terminal" to do script "cd '${q}' && claude --resume ${sessionId}"`, "-e", 'tell application "Terminal" to activate'], { detached: true, stdio: "ignore" }).unref();
  } else {
    const q = cwd.replace(/'/g, "'\\''");
    spawn("x-terminal-emulator", ["-e", "bash", "-lc", `cd '${q}' && claude --resume ${sessionId}; exec bash`], { detached: true, stdio: "ignore" }).unref();
  }
}

export async function startUi({ port = 4377, open = true } = {}) {
  const token = crypto.randomBytes(24).toString("base64url");

  const api = {
    "GET /api/status": async () => {
      const cfg = core.loadConfig();
      const label = cfg.backend ? core.openStore(cfg).label : null;
      return { configured: !!cfg.backend, machine: cfg.machine, backend: cfg.backend, label, repo: cfg.repo, host: cfg.host, store: cfg.store, encrypted: !!cfg.key, platform: process.platform };
    },
    "POST /api/setup": (b) => core.setup(b),
    "GET /api/link": async () => ({ command: core.linkCommand() }),
    "GET /api/machines": () => core.listMachines(core.loadConfig()),
    "GET /api/sessions": (_, q) => core.listSessions(core.loadConfig(), q.get("machine"), { limit: Number(q.get("limit")) || 50 }),
    "POST /api/restore": (b) => core.restore(core.loadConfig(), b),
    "POST /api/take": (b) => core.takeBaton(core.loadConfig(), b.sessionId),
    "POST /api/open-terminal": async (b) => {
      openTerminal(b.cwd, b.sessionId);
      return { ok: true };
    },
  };

  const server = http.createServer(async (req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") {
      res.writeHead(403).end();
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/dashboard")) {
      // 페이지는 토큰을 쿼리로 받아 연다. 토큰 없는 접근에는 페이지를 주지 않는다.
      if (u.searchParams.get("t") !== token) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" }).end("tensei: 터미널에 표시된 주소로 여세요.");
        return;
      }
      const built = path.join(DASHBOARD_DIR, "index.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...PAGE_HEADERS });
      res.end(fs.readFileSync(fs.existsSync(built) ? built : FALLBACK_HTML, "utf8"));
      return;
    }
    if (req.method === "GET" && !u.pathname.startsWith("/api/") && serveAsset(res, u.pathname)) return;

    const handler = api[`${req.method} ${u.pathname}`];
    if (!handler) return json(404, { error: "없는 경로" });
    if (req.headers["x-tensei-token"] !== token) return json(403, { error: "토큰이 맞지 않습니다. 대시보드를 다시 여세요." });
    try {
      let body = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      }
      json(200, await handler(body, u.searchParams));
    } catch (e) {
      json(400, { error: e.message });
    }
  });

  const listen = (p) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => resolve(server.address().port));
    });
  let actual;
  try {
    actual = await listen(port);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
    actual = await listen(0);
  }
  const url = `http://127.0.0.1:${actual}/?t=${token}`;
  if (open) openInBrowser(url);
  return { url, token, port: actual, close: () => new Promise((r) => server.close(r)) };
}
