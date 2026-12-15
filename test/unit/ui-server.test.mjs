import "../helpers/unit-env.mjs";
// 대시보드 서버(lib/ui-server.mjs)의 단위 테스트: 터미널 열기, 지우기 요청 확인, 오류 코드·오류 화면, 계정 사진
import { test } from "node:test";
import assert from "node:assert/strict";
import { ERROR_PAGE_CSP, deleteRequest, errorBody, errorPage, pageHeaders, pickLang, terminalCommand } from "../../lib/ui-server.mjs";
import { parseConnectCode, parseInterval, resumeCommand } from "../../lib/core.mjs";
import { accountFrom, accountInfo, checkHost, safeUrl } from "../../lib/stores.mjs";
import { MESSAGES } from "../../lib/i18n.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 터미널 열기: 작업 폴더는 코드로 해석되지 않고 데이터로만 넘어가야 한다 ----------

const sid = "0f8e2c1a-1234-4abc-9def-0123456789ab";

test("터미널 열기: 작업 폴더는 코드로 해석되지 않고 데이터로만 넘어가야 한다", async () => {
  const hostileWin = [
    "C:\\work\\proj",
    "C:\\x'; calc; '",
    "C:\\a’;calc;‘", // PowerShell 은 ‘ ’ ‚ ‛ 도 작은따옴표로 읽는다
    "C:\\a‚;Start-Process calc;‛",
    'C:\\a" & calc & "',
    "C:\\a & calc",
    "C:\\a ^& calc %PATH% !x!",
    "C:\\$(calc)\\`whoami`",
    "C:\\a|calc>out",
  ];
  const hostilePosix = ["/home/me/proj", "/tmp/x'; touch pwned; '", '/tmp/a" ; rm -rf ~ ; "', "/tmp/$(touch pwned)", "/tmp/`id`", "/tmp/a’b", "/tmp/a\\'; id; \\'"];

  for (const cwd of hostileWin) {
    const c = terminalCommand("win32", cwd, sid);
    assert.equal(c.file, "cmd.exe");
    assert.deepEqual(c.args, ["/d", "/c", "start", "", "cmd.exe", "/k", "claude", "--resume", sid]);
    assert.equal(c.options.cwd, cwd);
  }
  ok("Windows: 작업 폴더는 spawn 의 cwd 로만 넘기고, 명령 인자는 늘 고정값 + 세션 ID");

  for (const cwd of hostilePosix) {
    const linux = terminalCommand("linux", cwd, sid);
    assert.equal(linux.file, "x-terminal-emulator");
    assert.deepEqual(linux.args, ["-e", "bash", "-lc", `claude --resume ${sid}; exec bash`]);
    assert.equal(linux.options.cwd, cwd);

    const mac = terminalCommand("darwin", cwd, sid);
    assert.equal(mac.file, "osascript");
    // 스크립트 줄(-e 다음 값)은 경로와 상관없이 늘 같고, 경로·세션 ID 는 맨 끝 인자로만 들어간다.
    const base = terminalCommand("darwin", "/plain", sid).args.slice(0, -2);
    assert.deepEqual(mac.args.slice(0, -2), base);
    assert.deepEqual(mac.args.slice(-2), [cwd, sid]);
    for (const a of base) assert.ok(!a.includes(cwd));
  }
  ok("macOS / Linux: 경로는 AppleScript 인자 또는 cwd 로만, 스크립트 본문은 고정");

  for (const bad of ["a;calc", "$(calc)", "../x", "x y", "-rf", "", "a'b", "s1\n", "x".repeat(200), null, 42]) {
    for (const p of ["win32", "darwin", "linux"]) assert.throws(() => terminalCommand(p, p === "win32" ? "C:\\x" : "/x", bad), /세션 ID/);
  }
  ok("세션 ID 는 영문·숫자·-_ 만 (옵션처럼 보이는 '-' 시작도 거부)");

  for (const [p, cwd] of [
    ["win32", "relative\\path"],
    ["win32", "C:\\a\nb"],
    ["win32", "\\\\server\\share\\proj"],
    ["darwin", "relative"],
    ["darwin", "/tmp/a\nb"],
    ["linux", "/tmp/a\u0000b"],
    ["linux", ""],
  ]) {
    assert.throws(() => terminalCommand(p, cwd, sid));
  }
  ok("상대 경로·제어 문자·네트워크 경로는 거부");

});

// ---------- 지우기 요청 확인 (대시보드): 경로 탈출이 되는 이름은 받지 않고, 확인 값이 같아야 한다 ----------
test("지우기 요청 확인 (대시보드): 경로 탈출이 되는 이름은 받지 않고, 확인 값이 같아야 한다", async () => {

  assert.deepEqual(deleteRequest({ machine: "pc-A.1", sessionId: sid, confirm: sid }, "session"), { machine: "pc-A.1", sessionId: sid });
  assert.deepEqual(deleteRequest({ machine: "pc_B", confirm: "pc_B" }, "machine"), { machine: "pc_B" });
  for (const bad of [
    null,
    { machine: "pcA", sessionId: sid },
    { machine: "pcA", sessionId: sid, confirm: sid.toUpperCase() },
    { machine: "pcA", sessionId: sid, confirm: [sid] },
    { machine: "..", sessionId: sid, confirm: sid },
    { machine: "pcA", sessionId: ".", confirm: "." },
    { machine: "pcA", sessionId: "../x", confirm: "../x" },
    { machine: "pcA", sessionId: "a\\b", confirm: "a\\b" },
    { machine: "pcA", sessionId: "a b", confirm: "a b" },
    { machine: "pcA", sessionId: "x".repeat(129), confirm: "x".repeat(129) },
    { machine: "pc/A", sessionId: sid, confirm: sid },
    { machine: 42, sessionId: sid, confirm: sid },
  ]) assert.throws(() => deleteRequest(bad, "session"), undefined, JSON.stringify(bad));
  for (const bad of [{ machine: "pcA" }, { machine: "pcA", confirm: "pca" }, { machine: "..", confirm: ".." }, { machine: "", confirm: "" }, { machine: "a:b", confirm: "a:b" }]) {
    assert.throws(() => deleteRequest(bad, "machine"), undefined, JSON.stringify(bad));
  }
  for (const name of ["__proto__", "constructor", "prototype"]) {
    assert.throws(() => deleteRequest({ machine: name, confirm: name }, "machine"), undefined, name);
    assert.throws(() => deleteRequest({ machine: "pcA", sessionId: name, confirm: name }, "session"), undefined, name);
  }
  ok("대시보드 지우기 요청: 이름 형식(경로 탈출 막음)과 확인 값(그대로 다시 보낸 이름)을 확인");
});

// ---------- 오류의 고정 코드: 대시보드가 고른 언어로 보여 줄 수 있게 (문구는 지금 언어, 여기서는 고정한 한국어) ----------
test("오류의 고정 코드: 대시보드가 고른 언어로 보여 줄 수 있게", async () => {
  const codeOf = (fn) => {
    try {
      fn();
    } catch (e) {
      return { code: e.code, params: e.params, message: e.message };
    }
    throw new Error("오류가 나지 않음");
  };
  const iv = codeOf(() => parseInterval(7));
  assert.equal(iv.code, "INTERVAL_INVALID");
  assert.deepEqual(iv.params, { min: 15, max: 1440 });
  assert.match(iv.message, /자동 백업 간격은/, "문구는 지금 언어(한국어)로");
  assert.equal(codeOf(() => parseConnectCode("hello")).code, "CONNECT_CODE_INVALID");
  assert.equal(codeOf(() => parseConnectCode("tensei-secret:v1:" + Buffer.from('{"backend":"x"}').toString("base64url"))).code, "CONNECT_CODE_INVALID");
  assert.equal(codeOf(() => checkHost("gitlab.com@evil.example")).code, "GITLAB_HOST_INVALID");
  assert.equal(codeOf(() => deleteRequest({ machine: "pcA" }, "machine")).code, "DELETE_NOT_CONFIRMED");
  assert.equal(codeOf(() => deleteRequest({ machine: "../x", confirm: "../x" }, "machine")).code, "MACHINE_NAME_INVALID");
  assert.equal(codeOf(() => deleteRequest({ machine: "pcA", sessionId: "a/b", confirm: "a/b" }, "session")).code, "SESSION_ID_INVALID");
  assert.equal(codeOf(() => deleteRequest(null, "session")).code, "BAD_REQUEST");
  assert.equal(codeOf(() => terminalCommand("win32", "\\\\server\\share", sid)).code, "TERMINAL_NETWORK_PATH");
  assert.equal(codeOf(() => terminalCommand("linux", "rel/dir", sid)).code, "CWD_NOT_ABSOLUTE");
  assert.equal(codeOf(() => resumeCommand("C:\\x", "a;b")).code, "SESSION_ID_INVALID");
  // 응답 모양: 코드가 있으면 code·params 를 함께, 없으면 error 만
  assert.deepEqual(errorBody(Object.assign(new Error("문구"), { code: "X_Y", params: { a: 1 } })), { error: "문구", code: "X_Y", params: { a: 1 } });
  assert.deepEqual(errorBody(new Error("문구")), { error: "문구" });
  ok("오류의 고정 코드: 대시보드용 code·params 를 붙이고, 문구는 지금 언어로");
});

// ---------- 대시보드 서버의 오류 화면 (404 / 403 / 500) ----------

test("대시보드 서버의 오류 화면 (404 / 403 / 500)", async () => {
  // 브라우저 언어: q 가 큰 것부터 지원하는 첫 언어, 없으면 영어
  assert.equal(pickLang("ko-KR,ko;q=0.9,en-US;q=0.8"), "ko");
  assert.equal(pickLang("en-US,en;q=0.9,ko;q=0.8"), "en");
  assert.equal(pickLang("fr;q=1, ko;q=0.4, en;q=0.2"), "ko");
  assert.equal(pickLang("ko;q=0, en;q=0.5"), "en", "q=0 은 받지 않는다는 뜻");
  for (const v of [undefined, "", "fr-FR,de", "*", ";;;", 42]) assert.equal(pickLang(v), "en", `기본값이 영어가 아님: ${v}`);
  const p404 = errorPage(404, "ko", { withAssets: false });
  assert.match(p404, /^<!DOCTYPE html>/);
  assert.match(p404, /<html lang="ko"/);
  assert.match(p404, /<span class="code">404<\/span>/);
  assert.match(p404, /迷子/);
  assert.match(p404, /<code>\/tensei<\/code>/, "문구의 `…` 가 코드로 보이지 않음");
  assert.doesNotMatch(p404, /<script|<link rel="stylesheet"/);
  const p403 = errorPage(403, "en", { home: "http://127.0.0.1:4377/", withAssets: false });
  assert.match(p403, /禁止/);
  assert.match(p403, /href="http:\/\/127\.0\.0\.1:4377\/"/);
  // 모르는 상태 코드는 500 화면, 바깥 값은 이스케이프
  const p500 = errorPage(418, "en", { home: '"><script>x</script>', withAssets: false });
  assert.match(p500, /<span class="code">500<\/span>/);
  assert.match(p500, /The dashboard hit an error/);
  assert.ok(!p500.includes("<script>x"), "주소가 이스케이프되지 않음");
  assert.match(ERROR_PAGE_CSP, /default-src 'none'/);
  assert.doesNotMatch(ERROR_PAGE_CSP, /script-src/);
  assert.match(ERROR_PAGE_CSP, /frame-ancestors 'none'/);
  // 두 언어 모두 화면 문구가 있다
  for (const l of ["ko", "en"]) for (const c of [403, 404, 500]) for (const k of ["title", "text", "action"]) assert.ok(MESSAGES[l][`ui.page.${c}.${k}`], `${l} 문구 없음: ui.page.${c}.${k}`);
  ok("대시보드 서버의 오류 화면: 브라우저 언어(한국어·영어, 기본 영어), 스크립트 없는 CSP, 바깥 값 이스케이프");
});

// ---------- 대시보드 상단바의 계정 사진 ----------

test("대시보드 상단바의 계정 사진", async () => {
  const gh = { backend: "github", repo: "me/tensei-sessions" };
  const gl = { backend: "gitlab", repo: "grp/tensei", host: "git.example.com" };
  // 사진·프로필 주소는 https 이고 허용한 출처일 때만. 다른 출처·http·data:·계정 정보가 든 주소는 버린다 (CSP img-src 와 같은 목록)
  assert.equal(safeUrl("https://avatars.githubusercontent.com/u/1?v=4", ["https://avatars.githubusercontent.com"]), "https://avatars.githubusercontent.com/u/1?v=4");
  for (const bad of ["http://avatars.githubusercontent.com/u/1", "https://evil.example/a.png", "data:image/png;base64,AA", "javascript:alert(1)", "https://x@avatars.githubusercontent.com/u/1", 42, null])
    assert.equal(safeUrl(bad, ["https://avatars.githubusercontent.com"]), null, `받으면 안 되는 주소: ${bad}`);
  const a = accountFrom(gh, { login: "me", name: " Me ", html_url: "https://github.com/me", avatar_url: "https://evil.example/x.png", email: "me@example.com", token: "x" });
  assert.deepEqual(a, { backend: "github", login: "me", name: "Me", profileUrl: "https://github.com/me", avatarUrl: null, source: "user" });
  const b = accountFrom(gl, { username: "me", web_url: "https://evil.example/me", avatar_url: "https://secure.gravatar.com/avatar/abc?s=80" });
  assert.equal(b.profileUrl, "https://git.example.com/me", "다른 서버의 프로필 주소를 그대로 씀");
  assert.equal(b.avatarUrl, "https://secure.gravatar.com/avatar/abc?s=80");
  assert.equal(accountFrom(gh, { login: "<script>" }).login, null);
  // CSP img-src 는 저장소 종류에 맞는 출처만
  assert.match(pageHeaders(gh)["Content-Security-Policy"], /img-src 'self' data: https:\/\/avatars\.githubusercontent\.com;/);
  assert.match(pageHeaders(gl)["Content-Security-Policy"], /img-src 'self' data: https:\/\/git\.example\.com https:\/\/secure\.gravatar\.com https:\/\/www\.gravatar\.com;/);
  assert.match(pageHeaders({ backend: "folder" })["Content-Security-Policy"], /img-src 'self' data:;/);
  assert.match(pageHeaders({ backend: "gitlab", host: "bad host/x" })["Content-Security-Policy"], /img-src 'self' data: https:\/\/gitlab\.com /, "잘못된 서버 주소가 CSP 에 들어감");

  // GitHub/GitLab 에 닿지 않아도(닫힌 포트) 던지지 않고 저장소 주인으로 대신한다. folder 는 요청하지 않는다.
  const saved = { ...process.env };
  try {
    Object.assign(process.env, { TENSEI_GITHUB_API: "http://127.0.0.1:9", TENSEI_GITLAB_API: "http://127.0.0.1:9/api/v4", TENSEI_GITHUB_TOKEN: "x", TENSEI_GITLAB_TOKEN: "x" });
    assert.deepEqual(await accountInfo(gh, { timeoutMs: 3000 }), {
      backend: "github", login: "me", name: null, profileUrl: "https://github.com/me", avatarUrl: "https://avatars.githubusercontent.com/me", source: "owner",
    });
    // (TENSEI_GITLAB_API 로 API 서버를 바꾸면 프로필도 그 서버 — 저장소 이름표와 같다)
    assert.deepEqual(await accountInfo(gl, { timeoutMs: 3000 }), { backend: "gitlab", login: "grp", name: null, profileUrl: "https://127.0.0.1:9/grp", avatarUrl: null, source: "owner" });
    assert.deepEqual(await accountInfo({ backend: "folder", store: "/x" }), { backend: "folder", login: null, name: null, profileUrl: null, avatarUrl: null, source: null });
    // 토큰이 없어도(gh CLI 도 못 찾게 PATH 를 비움) 던지지 않는다
    for (const k of ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) delete process.env[k];
    process.env.PATH = "";
    assert.equal((await accountInfo(gh, { timeoutMs: 3000 })).source, "owner");
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
  ok("계정 사진: 허용한 출처의 https 주소만, CSP img-src 도 같은 출처만, GitHub/GitLab 에 닿지 않거나 토큰이 없어도 저장소 주인으로 대신");
});
