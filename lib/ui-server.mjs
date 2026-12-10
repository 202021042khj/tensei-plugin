// tensei 대시보드 — 이 PC에서만 열리는 작은 웹 서버.
//
// 보안:
//   - 127.0.0.1 에만 연다 (같은 네트워크의 다른 기기에서 접속 불가).
//   - 실행마다 임의 토큰을 만들고, 모든 API 요청에 X-Tensei-Token 헤더를 요구한다.
//     다른 웹사이트가 브라우저를 이용해 이 API 를 몰래 부르는 것(CSRF)을 막는다.
//   - Host 헤더가 127.0.0.1/localhost 가 아니면 거부한다 (DNS 리바인딩 방지).
//   - 페이지(HTML)는 토큰 없이도 준다. 비밀 값이 없는 정적 파일이고, 토큰은 대시보드가 주소의 ?t= 에서 읽어
//     이 탭의 sessionStorage 에만 둔다 (새로고침해도 이어서 쓰고, 탭을 닫으면 사라진다). 토큰이 없거나 지난 실행의
//     토큰이면 대시보드가 다시 여는 방법을 안내한다. 쿠키로 바꾸지 않는다: 127.0.0.1 의 다른 페이지가 같은 사이트라 CSRF 가 된다.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import * as core from "./core.mjs";
import * as up from "./uploader.mjs";
import { coded } from "./errors.mjs";
import { DEFAULT_LANG, normalizeLang, t } from "./i18n.mjs";
import { accountInfo, avatarOrigins, tokenSource } from "./stores.mjs";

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

// img-src: 같은 출처와, 상단바의 계정 사진을 받을 출처만 (GitHub: avatars.githubusercontent.com,
// GitLab: 설정한 서버와 Gravatar). 사진은 브라우저가 그 출처에서 직접 받는다 (Referrer-Policy: no-referrer 라 주소가 새지 않는다).
// 지금 설정의 출처로 만든다. 대시보드에서 처음 설정한 직후에는 새로고침 전까지 사진 대신 첫 글자가 보일 수 있다.
export function pageHeaders(cfg = {}) {
  const img = ["'self'", "data:", ...avatarOrigins(cfg.backend, cfg.host)].join(" ");
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy": `default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; img-src ${img}; frame-ancestors 'none'`,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  };
}

// 계정(사진·이름)은 잘 바뀌지 않으므로 같은 저장소 설정이면 10분 동안 다시 묻지 않는다.
// 실패한 결과(저장소 주인으로 대신한 것)는 1분만 둔다. 같은 때 들어온 요청은 하나로 묶는다.
const ACCOUNT_TTL = 10 * 60 * 1000;
const ACCOUNT_FAIL_TTL = 60 * 1000;

// /_next/... 같은 빌드 파일. 대시보드 폴더 밖으로 나가는 경로는 거부한다.
function serveAsset(res, pathname) {
  if (!fs.existsSync(DASHBOARD_DIR)) return false;
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false; // 잘못된 %-인코딩 (%E0%A4%A 등). 던지면 서버 프로세스가 죽는다.
  }
  const file = path.normalize(path.join(DASHBOARD_DIR, rel));
  if (!file.startsWith(DASHBOARD_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] ?? "application/octet-stream", "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" });
  fs.createReadStream(file).on("error", () => res.destroy()).pipe(res);
  return true;
}

// cmd.exe 는 PATH 로 찾지 않고 전체 경로로 부른다. 시스템 PATH 가 %SystemRoot% 를 풀지 않는 형식(REG_SZ)으로
// 저장된 PC에서는 PATH 에 System32 가 빠져 "spawn cmd ENOENT" 로 서버가 죽었다.
export function winCmd() {
  return process.env.ComSpec || path.win32.join(process.env.SystemRoot || process.env.windir || "C:\\Windows", "System32", "cmd.exe");
}

// 브라우저를 연다. 실패해도(브라우저 실행 프로그램이 없어도) 대시보드 서버는 죽지 않고, 주소를 직접 열면 된다.
export function openInBrowser(url) {
  const [cmd, args] =
    process.platform === "win32" ? [winCmd(), ["/d", "/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
  child.on("error", (e) => console.error(t("ui.browserFailed", { error: e.code ?? e.message })));
  child.unref();
}

// 세션 ID 는 명령 줄에 들어가므로 영문·숫자·-_ 만 받는다. 첫 글자가 '-' 면 옵션으로 읽힐 수 있어 막는다.
const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
// 저장소에 있는 이름(컴퓨터 이름, 예전 형식의 세션 ID 포함)은 영문·숫자·._- 만. '.' 와 '..' 는 경로 탈출이라 막는다.
const STORE_NAME = /^(?!\.{1,2}$)[\w.-]{1,128}$/;

// 지우기 요청 확인: 형식이 맞는 이름이고, 사용자가 확인 창에서 그 이름을 그대로 다시 보냈는지 (실수로 불리지 않게).
export function deleteRequest(b, what) {
  if (!b || typeof b !== "object") throw coded("BAD_REQUEST", "ui.badRequest");
  const machine = b.machine;
  if (typeof machine !== "string" || !STORE_NAME.test(machine)) throw coded("MACHINE_NAME_INVALID", "ui.machineNameInvalid");
  if (what === "machine") {
    if (b.confirm !== machine) throw coded("DELETE_NOT_CONFIRMED", "ui.deleteMachineUnconfirmed");
    return { machine };
  }
  const sessionId = b.sessionId;
  if (typeof sessionId !== "string" || !STORE_NAME.test(sessionId)) throw coded("SESSION_ID_INVALID", "ui.sessionIdInvalid");
  if (b.confirm !== sessionId) throw coded("DELETE_NOT_CONFIRMED", "ui.deleteSessionUnconfirmed");
  return { machine, sessionId };
}

// 새 터미널에서 claude --resume 을 실행할 명령을 만든다 (실행은 하지 않는 순수 함수 — 테스트용으로 따로 둔다).
// 작업 폴더(cwd)는 어떤 셸에도 코드로 끼워 넣지 않는다:
//   - Windows / Linux: 프로세스의 작업 폴더(spawn 의 cwd 옵션)로만 넘기고, 새 창은 그 폴더를 물려받는다.
//     (예전에는 PowerShell 명령 문자열에 넣었는데, PowerShell 은 ‘ ’ ‚ ‛ 도 작은따옴표로 읽어 따옴표를 빠져나갈 수 있었다.)
//   - macOS: AppleScript 의 인자(argv)로 넘기고 `quoted form of` 로 셸 따옴표를 씌운다. 스크립트 본문은 늘 같다.
// 반환: { file, args, options }
export function terminalCommand(platform, cwd, sessionId, cmdExe = "cmd.exe") {
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw coded("SESSION_ID_INVALID", "ui.sessionIdInvalid");
  // 줄바꿈 같은 제어 문자가 든 경로는 받지 않는다.
  if (typeof cwd !== "string" || !cwd || /[\u0000-\u001f\u007f]/.test(cwd)) throw coded("CWD_INVALID", "ui.cwdInvalid");
  const p = platform === "win32" ? path.win32 : path.posix;
  if (!p.isAbsolute(cwd)) throw coded("CWD_NOT_ABSOLUTE", "ui.cwdNotAbsolute", { cwd });
  if (platform === "win32") {
    // cmd 는 \\server\share 같은 네트워크 경로를 작업 폴더로 쓰지 못하고 C:\Windows 로 바꿔 버린다.
    if (/^[\\/]{2}/.test(cwd)) throw coded("TERMINAL_NETWORK_PATH", "ui.networkPath");
    // start 는 새 콘솔 창을 열고, 그 창의 cmd 는 작업 폴더를 그대로 물려받는다. 인자는 모두 고정값과 세션 ID 뿐이다.
    return { file: cmdExe, args: ["/d", "/c", "start", "", cmdExe, "/k", "claude", "--resume", sessionId], options: { cwd } };
  }
  if (platform === "darwin") {
    const script = [
      "on run argv",
      'tell application "Terminal"',
      'do script "cd " & quoted form of (item 1 of argv) & " && claude --resume " & quoted form of (item 2 of argv)',
      "activate",
      "end tell",
      "end run",
    ];
    return { file: "osascript", args: [...script.flatMap((l) => ["-e", l]), cwd, sessionId], options: { cwd } };
  }
  return { file: "x-terminal-emulator", args: ["-e", "bash", "-lc", `claude --resume ${sessionId}; exec bash`], options: { cwd } };
}

// 새 터미널 창에서 claude --resume 을 실행한다.
export function openTerminal(cwd, sessionId) {
  const { file, args, options } = terminalCommand(process.platform, cwd, sessionId, process.platform === "win32" ? winCmd() : undefined);
  let isDir = false;
  try {
    isDir = fs.statSync(cwd).isDirectory();
  } catch {
    /* 없음 */
  }
  if (!isDir) throw coded("CWD_NOT_FOUND", "ui.cwdNotFound", { cwd });
  const child = spawn(file, args, { ...options, detached: true, stdio: "ignore" });
  child.on("error", () => {}); // 터미널 프로그램이 없어도 대시보드 서버는 죽지 않게 한다.
  child.unref();
}

// 오류 응답: { error: 한국어 문구, code?: 고정 코드, params?: 문구에 들어가는 값 } (lib/errors.mjs).
// 대시보드는 code 로 고른 언어의 문구를 찾고, 모르는 코드면 error 를 그대로 보여 준다.
export function errorBody(e) {
  return {
    error: e?.message ?? String(e),
    ...(typeof e?.code === "string" ? { code: e.code } : {}),
    ...(e?.params && typeof e.params === "object" ? { params: e.params } : {}),
  };
}

// ---------- 브라우저로 연 주소의 오류 화면 (404 / 403 / 500) ----------
// API(/api/*)는 지금처럼 JSON { error, code } 로 답하고, 그 밖의 주소는 사이트(tensei-fe)의 오류 화면과 같은 모양의 HTML 로 답한다.
// 언어는 브라우저의 Accept-Language 로 고른다 (플러그인 메시지 언어와 따로다. 대시보드 화면처럼 한국어·영어, 모르면 영어).

// "ko-KR,ko;q=0.9,en;q=0.8" → "ko". q 가 큰 것부터 지원하는 첫 언어. 없으면 영어.
export function pickLang(header) {
  if (typeof header !== "string") return DEFAULT_LANG;
  const tags = header
    .split(",")
    .map((part, i) => {
      const [tag, ...params] = part.trim().split(";");
      const q = params.map((p) => p.trim()).find((p) => p.startsWith("q="));
      const w = q ? Number(q.slice(2)) : 1;
      return { tag, w: Number.isFinite(w) ? w : 0, i };
    })
    .filter((x) => x.tag && x.w > 0)
    .sort((a, b) => b.w - a.w || a.i - b.i);
  for (const { tag } of tags) {
    const l = normalizeLang(tag);
    if (l) return l;
  }
  return DEFAULT_LANG;
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
// 문구의 `…` 를 <code> 로. 이스케이프한 뒤에 바꾸므로 문구에 든 꺾쇠는 그대로 글자로 보인다.
const richText = (s) => escapeHtml(s).replace(/`([^`]+)`/g, "<code>$1</code>");

// 사이트 오류 화면(tensei-fe components/common/ErrorView.tsx)과 같은 한자
const PAGE_KANJI = { 403: "禁止", 404: "迷子", 500: "故障" };

// 대시보드 빌드(index.html)에서 글꼴을 정하는 CSS 와 <html> 의 글꼴 변수 클래스를 빌려 온다.
// 이름에 해시가 붙어 빌드마다 바뀌므로 그때그때 읽는다. 못 찾으면 시스템 글꼴로 보인다 (모양만 조금 다르다).
function dashboardFonts() {
  try {
    const html = fs.readFileSync(path.join(DASHBOARD_DIR, "index.html"), "utf8");
    const sheets = [...html.matchAll(/<link rel="stylesheet" href="(\/_next\/static\/[\w./-]+\.css)"/g)].map((m) => m[1]);
    const cls = (/<html[^>]*\sclass="([\w\s-]*)"/.exec(html)?.[1] ?? "").trim();
    return { sheets, cls };
  } catch {
    return { sheets: [], cls: "" };
  }
}

// 오류 화면 HTML. status: 403 | 404 | 500 (그 밖은 500 으로). home: 버튼이 가는 주소.
// withAssets: 대시보드의 CSS(글꼴)를 불러올지. Host 가 잘못된 요청(403)에는 쓰지 않는다 — 같은 잘못된 Host 로 받다가 또 403 이 된다.
// 요청 주소 같은 바깥 값은 넣지 않는다.
export function errorPage(status, lang, { home = "/", withAssets = true } = {}) {
  const s = PAGE_KANJI[status] ? status : 500;
  const m = (k) => t(`ui.page.${s}.${k}`, {}, lang);
  const { sheets, cls } = withAssets ? dashboardFonts() : { sheets: [], cls: "" };
  const title = m("title");
  return `<!DOCTYPE html>
<html lang="${escapeHtml(lang)}" class="${escapeHtml(cls)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(`${s} ${title} — tensei`)}</title>
${sheets.map((h) => `<link rel="stylesheet" href="${escapeHtml(h)}">`).join("\n")}
<style>
  :root { color-scheme: dark; --ink: #0b1026; --washi: #efe7d6; --mist: #8c90ae; --akane: #e3242b; --rei: #4fe3d6;
    --f-ui: var(--font-ui, system-ui), "Segoe UI", "Apple SD Gothic Neo", "Malgun Gothic", sans-serif;
    --f-display: var(--font-dela, "Arial Black"), "Arial Black", Impact, sans-serif;
    --f-mincho: var(--font-shippori, Georgia), Georgia, "Yu Mincho", "Hiragino Mincho ProN", "Noto Serif JP", "Noto Serif KR", Batang, serif;
    --f-mono: var(--font-code, ui-monospace), ui-monospace, "Cascadia Code", Consolas, monospace; }
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body { display: flex; min-height: 100vh; flex-direction: column; background: var(--ink); color: var(--washi); font: 16px/1.5 var(--f-ui); -webkit-font-smoothing: antialiased; }
  header { display: flex; align-items: center; gap: 14px; padding: 14px 20px; border-bottom: 1px solid rgb(239 231 214 / .12); }
  .mark { font: 700 24px/1 var(--f-mincho); color: var(--akane); }
  .name { font: 18px/1 var(--f-display); letter-spacing: .12em; }
  .where { padding-left: 12px; border-left: 1px solid rgb(239 231 214 / .22); font: 12px/1 var(--f-mono); color: var(--mist); }
  main { position: relative; isolation: isolate; display: flex; flex: 1; overflow: hidden; }
  .rain { position: absolute; inset: 0; z-index: -1; pointer-events: none; opacity: .3;
    background-image: repeating-linear-gradient(100deg, transparent 0 46px, rgb(239 231 214 / .18) 46px 47px, transparent 47px 96px), repeating-linear-gradient(104deg, transparent 0 71px, rgb(79 227 214 / .12) 71px 72px, transparent 72px 140px);
    background-size: 96px 220px, 140px 300px; -webkit-mask-image: linear-gradient(to bottom, #000, transparent 75%); mask-image: linear-gradient(to bottom, #000, transparent 75%); }
  .wrap { position: relative; display: grid; align-content: center; gap: 40px; width: 100%; max-width: 1440px; margin: 0 auto; padding: 96px 20px 80px; }
  .tick { position: absolute; top: 40px; left: 20px; width: 14px; height: 14px; border-top: 2px solid var(--akane); border-left: 2px solid var(--akane); }
  .copy { display: flex; max-width: 640px; flex-direction: column; }
  h1 { margin: 0; font-weight: inherit; }
  .code { display: block; font: clamp(88px, 26vw, 168px)/.9 var(--f-display); letter-spacing: -.01em; font-variant-numeric: tabular-nums; text-shadow: 10px 12px 0 rgb(0 0 0 / .55); }
  .title { display: block; margin-top: 32px; font: 700 28px/1.3 var(--f-mincho); text-wrap: balance; word-break: keep-all; }
  p { margin: 20px 0 0; max-width: 560px; font-size: 17px; line-height: 30px; color: rgb(239 231 214 / .85); text-wrap: pretty; word-break: keep-all; }
  code { padding: 1px 6px; background: rgb(239 231 214 / .08); font: .9em var(--f-mono); color: var(--washi); white-space: nowrap; }
  .actions { margin-top: 40px; }
  .btn { display: inline-flex; align-items: center; padding: 16px 28px; background: var(--akane); color: var(--washi); font: 600 16px/1.5 var(--f-ui); letter-spacing: .02em; text-decoration: none; transition: background-color 150ms ease, transform 150ms ease; }
  .btn:hover { background: rgb(227 36 43 / .85); }
  .btn:active { transform: scale(.98); }
  :focus-visible { outline: 2px solid var(--rei); outline-offset: 2px; }
  /* 휴대폰: 코드 위 오른쪽에 두고 아래쪽 절반을 코드 옆으로 겹친다. 768px 이상: 오른쪽 칸 */
  .kanji { order: -1; justify-self: end; margin-bottom: -112px; font: 700 64px/1.08 var(--f-mincho); color: var(--akane); writing-mode: vertical-rl; text-shadow: 6px 8px 0 rgb(0 0 0 / .5); user-select: none;
    animation: settle 700ms cubic-bezier(.2, .9, .3, 1); }
  @keyframes settle { from { opacity: 0; filter: blur(16px); transform: scale(1.05); } }
  @media (min-width: 768px) {
    header { padding: 14px 28px; }
    .wrap { grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 64px; padding: 112px 64px; }
    .tick { left: 40px; }
    .title { font-size: 40px; }
    p { font-size: 19px; }
    .kanji { order: 0; margin-bottom: 0; margin-right: clamp(0px, 4vw, 64px); font-size: clamp(120px, 13vw, 200px); }
  }
  @media (prefers-reduced-motion: reduce) { .kanji { animation: none; } .btn { transition: none; } }
</style>
</head>
<body>
<header><span class="mark">転生</span><span class="name">TENSEI</span><span class="where">${escapeHtml(t("ui.page.dashboard", {}, lang))}</span></header>
<main>
  <div class="rain" aria-hidden="true"></div>
  <div class="wrap">
    <span class="tick" aria-hidden="true"></span>
    <div class="copy">
      <h1><span class="code">${s}</span><span class="title">${escapeHtml(title)}</span></h1>
      <p>${richText(m("text"))}</p>
      <div class="actions"><a class="btn" href="${escapeHtml(home)}">${escapeHtml(m("action"))}</a></div>
    </div>
    <span class="kanji" aria-hidden="true">${PAGE_KANJI[s]}</span>
  </div>
</main>
</body>
</html>
`;
}

// 오류 화면의 CSP. 스크립트는 없고, 인라인 CSS 와 같은 출처의 CSS·글꼴만 쓴다.
export const ERROR_PAGE_CSP = "default-src 'none'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function sendErrorPage(req, res, status, opts) {
  const lang = pickLang(req.headers["accept-language"]);
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Language": lang,
    "Cache-Control": "no-store",
    "Content-Security-Policy": ERROR_PAGE_CSP,
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    Vary: "Accept-Language",
  });
  res.end(req.method === "HEAD" ? undefined : errorPage(status, lang, opts));
}

export async function startUi({ port = 4377, open = true } = {}) {
  const token = crypto.randomBytes(24).toString("base64url");
  let accountCache = null; // { key, at, ttl, value: Promise }

  const api = {
    "GET /api/status": async () => {
      const cfg = core.loadConfig();
      const label = cfg.backend ? core.openStore(cfg).label : null;
      // token: 토큰을 어디서 얻는지(환경 변수 이름 등)만. 토큰 값은 보내지 않는다.
      // schedule: 자동 백업 간격과 다음 자동 백업 시각, 아직 안 올라간 이 PC의 세션
      return { configured: !!cfg.backend, machine: cfg.machine, backend: cfg.backend, label, repo: cfg.repo, host: cfg.host, store: cfg.store, encrypted: !!cfg.key, token: tokenSource(cfg.backend, cfg.host), platform: process.platform, schedule: cfg.backend ? up.scheduleInfo(cfg) : null };
    },
    // 상단바의 계정: { backend, login, name, profileUrl, avatarUrl, source }. 실패해도 오류 없이 저장소 주인으로 대신한다
    // (folder 는 계정이 없어 모두 null). 상태(/api/status)와 따로 두어 GitHub·GitLab 이 느려도 대시보드가 먼저 뜬다.
    "GET /api/account": async () => {
      const cfg = core.loadConfig();
      const key = JSON.stringify([cfg.backend, cfg.repo, cfg.host]);
      const now = Date.now();
      if (!accountCache || accountCache.key !== key || now - accountCache.at > accountCache.ttl) {
        const entry = { key, at: now, ttl: ACCOUNT_TTL, value: null };
        entry.value = accountInfo(cfg).then((a) => {
          if (a.source === "owner") entry.ttl = ACCOUNT_FAIL_TTL;
          return a;
        }, (e) => {
          if (accountCache === entry) accountCache = null; // 던지지 않게 만들었지만, 혹시 던지면 다음 요청에서 다시 묻는다.
          throw e;
        });
        accountCache = entry;
      }
      return accountCache.value;
    },
    // 자동 백업 간격 (분). 0 = 끄기, 15~1440. 값은 서버에서 다시 확인한다.
    // lang: 플러그인 메시지(훅 알림·CLI·MCP 결과)의 언어 { setting: "ko" | "en" | "auto", lang, source }. 대시보드 화면의 언어와는 따로다.
    // 바꿀 때는 interval 이나 lang 하나만 보내도 된다.
    "GET /api/config": async () => ({ ...up.scheduleInfo(core.loadConfig()), lang: core.langInfo() }),
    "POST /api/config": async (b) => {
      const hasInterval = typeof b.interval === "number" || typeof b.interval === "string";
      if (!hasInterval && typeof b.lang !== "string") throw coded("INTERVAL_REQUIRED", b.lang === undefined ? "ui.intervalRequired" : "ui.configRequired");
      if (b.lang !== undefined) core.saveLang(b.lang);
      const info = hasInterval ? up.setIntervalMinutes(b.interval) : up.scheduleInfo(core.loadConfig());
      return { ...info, lang: core.langInfo() };
    },
    // 지금 올리기 (간격과 상관없이). sessionId 가 있으면 이 PC의 Claude Code 기록에서 그 세션을 찾아 올리고,
    // 없으면 아직 안 올라간 변경을 모두 올린다. 이 PC의 세션만 올릴 수 있다 (파일 경로는 받지 않는다).
    "POST /api/upload": async (b) => {
      const cfg = core.loadConfig();
      if (b.sessionId !== undefined && (typeof b.sessionId !== "string" || !SESSION_ID.test(b.sessionId))) throw coded("SESSION_ID_INVALID", "ui.sessionIdInvalid");
      const r = await up.uploadNow(cfg, { sessionId: b.sessionId });
      const results = r.results.map(({ sessionId, result: x }) => ({
        sessionId,
        status: x.status,
        ...(x.status === "uploaded" ? { messages: x.meta.messages, written: x.written, label: x.label } : {}),
        ...(x.status === "uploaded" && x.revived ? { revived: true } : {}),
        ...(x.status === "held-elsewhere" ? { holder: x.baton.holder } : {}),
        ...(x.message ? { message: x.message } : {}),
        // 실패(error)면 오류의 고정 코드와 값. 대시보드는 status 와 이 코드로 고른 언어의 문구를 고른다.
        ...(typeof x.code === "string" ? { code: x.code } : {}),
        ...(x.params ? { params: x.params } : {}),
      }));
      return { nothing: !!r.nothing, results, schedule: up.scheduleInfo(cfg) };
    },
    // 새로 설정 { backend, repo?, host?, store?, machine } 또는 연결 { connect: 연결 코드, machine, store? }
    "POST /api/setup": (b) => core.setup(b),
    // 연결 코드(비밀 값)와 다른 PC에서 실행할 명령(키 없음)
    "GET /api/link": async () => core.linkInfo(),
    // 키 교체. 실수로 불리지 않게 확인 값을 요구한다. 결과에 새 연결 코드가 들어 있다.
    "POST /api/rekey": async (b) => {
      if (b.confirm !== "rekey") throw coded("REKEY_NOT_CONFIRMED", "ui.rekeyUnconfirmed");
      // 업로드·요청 한도를 기다리는 동안에는 대시보드가 멈춘 것처럼 보이므로, `tensei ui` 를 띄운 터미널에 알린다.
      return core.rekey(core.loadConfig(), {
        onProgress: (p) => {
          if (p.phase === "wait-upload") process.stderr.write(`${t("ui.rekeyWaitUpload")}\n`);
          if (p.phase === "wait") process.stderr.write(`${t("ui.rekeyRateWait", { seconds: Math.ceil(p.ms / 1000) })}\n`);
        },
      });
    },
    "GET /api/machines": () => core.listMachines(core.loadConfig()),
    // 이 PC의 세션에는 아직 안 올라간 변경이 있는지(pending)도 붙인다.
    "GET /api/sessions": async (_, q) => {
      const cfg = core.loadConfig();
      const list = await core.listSessions(cfg, q.get("machine"), { limit: Number(q.get("limit")) || 50 });
      if (q.get("machine") !== cfg.machine) return list;
      const pending = new Set(up.pendingEntries(cfg).map((e) => e.sessionId));
      return list.map((s) => ({ ...s, pending: pending.has(s.sessionId) }));
    },
    // 세션 제목 바꾸기 { machine?, sessionId, title }. 이 PC가 올린 세션만 (다른 PC의 인덱스는 그 PC의 백업만 쓴다).
    // title 이 빈 글자면 붙인 제목을 지우고 자동 제목(/rename, Claude Code 제목, 첫 요청)으로 돌아간다. 80자까지.
    "POST /api/rename": async (b) => {
      const cfg = core.loadConfig();
      if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
      if (b.machine !== undefined && b.machine !== cfg.machine) throw coded("RENAME_OTHER_MACHINE", "ui.renameOtherMachine");
      if (typeof b.sessionId !== "string" || !SESSION_ID.test(b.sessionId)) throw coded("SESSION_ID_INVALID", "ui.sessionIdInvalid");
      if (typeof b.title !== "string") throw coded("TITLE_REQUIRED", "ui.titleRequired");
      return core.renameSession(cfg, { sessionId: b.sessionId, title: b.title, transcriptPath: up.findTranscript(cfg, b.sessionId) });
    },
    // 저장소에서 세션 하나 / PC 하나의 기록 지우기. 대화 기록 파일(~/.claude/projects)은 지우지 않는다.
    // 확인 창에서 받은 값(confirm)이 지울 세션 ID / 컴퓨터 이름과 같아야 한다.
    "POST /api/delete-session": async (b) => {
      const cfg = core.loadConfig();
      if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
      return core.deleteSession(cfg, deleteRequest(b, "session"));
    },
    "POST /api/delete-machine": async (b) => {
      const cfg = core.loadConfig();
      if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
      return core.deleteMachine(cfg, deleteRequest(b, "machine"));
    },
    "POST /api/restore": (b) => core.restore(core.loadConfig(), b),
    "POST /api/take": (b) => core.takeBaton(core.loadConfig(), b.sessionId),
    "POST /api/open-terminal": async (b) => {
      openTerminal(b.cwd, b.sessionId);
      return { ok: true };
    },
  };

  // 요청 하나를 처리하다 무엇이 던져져도 프로세스까지 올라가지 않게 한다.
  // (처리되지 않은 Promise 거부는 Node 를 끝내고, 대시보드를 띄운 MCP 서버도 함께 죽는다.)
  // 아직 답하기 전이면 API 는 JSON { code: "INTERNAL" }, 그 밖의 주소는 500 오류 화면으로 답한다.
  const server = http.createServer((req, res) => {
    handle(req, res).catch(() => {
      if (res.headersSent) return res.end();
      try {
        if (String(req.url || "").startsWith("/api/")) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ error: t("ui.internal"), code: "INTERNAL" }));
        } else sendErrorPage(req, res, 500);
      } catch {
        res.end();
      }
    });
  });

  const handle = async (req, res) => {
    const host = (req.headers.host || "").split(":")[0];
    if (host !== "127.0.0.1" && host !== "localhost") {
      // 다른 이름으로 들어온 요청 (DNS 리바인딩 등). API 는 빈 403, 페이지는 127.0.0.1 로 여는 법을 알리는 화면.
      // 화면에는 이 서버의 포트 말고는 아무 값도 넣지 않고, 이 이름으로 CSS 를 다시 받지 않는다.
      if (String(req.url || "").startsWith("/api/")) res.writeHead(403).end();
      else sendErrorPage(req, res, 403, { home: `http://127.0.0.1:${server.address().port}/`, withAssets: false });
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    const json = (status, data) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };

    if (req.method === "GET" && (u.pathname === "/" || u.pathname === "/dashboard")) {
      // 페이지는 토큰과 상관없이 준다 (맨 위 '보안' 참고). API 는 모두 X-Tensei-Token 을 요구한다.
      let cfg = {};
      try {
        cfg = core.loadConfig();
      } catch {
        /* 설정을 못 읽어도 페이지는 연다 */
      }
      const built = path.join(DASHBOARD_DIR, "index.html");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", ...pageHeaders(cfg) });
      res.end(fs.readFileSync(fs.existsSync(built) ? built : FALLBACK_HTML, "utf8"));
      return;
    }
    if (req.method === "GET" && !u.pathname.startsWith("/api/") && serveAsset(res, u.pathname)) return;

    // API 가 아닌 주소에서 찾지 못한 것은 오류 화면, API 는 JSON
    if (!u.pathname.startsWith("/api/")) return sendErrorPage(req, res, 404);
    const handler = api[`${req.method} ${u.pathname}`];
    if (!handler) return json(404, { error: t("ui.notFound"), code: "NOT_FOUND" });
    if (req.headers["x-tensei-token"] !== token) return json(403, { error: t("ui.badToken"), code: "BAD_TOKEN" });
    try {
      let body = {};
      if (req.method === "POST") {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        try {
          body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
        } catch {
          throw coded("BAD_REQUEST", "ui.badRequest");
        }
        if (!body || typeof body !== "object") throw coded("BAD_REQUEST", "ui.badRequest");
      }
      json(200, await handler(body, u.searchParams));
    } catch (e) {
      json(400, errorBody(e));
    }
  };

  const listen = (p) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => resolve(server.address().port));
    });
  let actual;
  try {
    actual = await listen(port);
  } catch (e) {
    // 쓰는 중인 포트(EADDRINUSE)이거나, Windows 가 다른 용도로 잡아 둔 포트 범위(EACCES, Hyper-V 등)면 빈 포트로
    if (e.code !== "EADDRINUSE" && e.code !== "EACCES") throw e;
    actual = await listen(0);
  }
  const url = `http://127.0.0.1:${actual}/?t=${token}`;
  if (open) openInBrowser(url);
  return { url, token, port: actual, close: () => new Promise((r) => server.close(r)) };
}
