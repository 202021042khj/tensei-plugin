// 창을 띄우지 않고 확인할 수 있는 단위 테스트. 실행: node test/unit.mjs
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ERROR_PAGE_CSP, deleteRequest, errorBody, errorPage, pageHeaders, pickLang, terminalCommand } from "../lib/ui-server.mjs";
import os from "node:os";
import path from "node:path";
import { cleanTitle, intervalLabel, parseConnectCode, parseInterval, resolveTitle, resumeCommand, timeAgo, transcriptTitle } from "../lib/core.mjs";
import { accountFrom, accountInfo, checkHost, folderStore, safeUrl, tokenSource } from "../lib/stores.mjs";
import { MESSAGES, describe, normalizeLang, recentPrompts, resolveLang, setLang, t, textLang } from "../lib/i18n.mjs";
import { coded } from "../lib/errors.mjs";
import { uploadMessage } from "../lib/uploader.mjs";

const ok = (msg) => console.log(`  ✓ ${msg}`);
console.log("\n[unit]");
// 메시지 언어는 한국어로 고정한다 (아래 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";

// ---------- 터미널 열기: 작업 폴더는 코드로 해석되지 않고 데이터로만 넘어가야 한다 ----------

const sid = "0f8e2c1a-1234-4abc-9def-0123456789ab";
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

// ---------- 자동 백업 간격: 0(끄기) 또는 15~1440 분의 정수만 ----------

for (const [v, n] of [["0", 0], [0, 0], ["15", 15], [30, 30], [" 60 ", 60], ["1440", 1440]]) assert.equal(parseInterval(v), n);
for (const bad of ["", null, undefined, "14", 14, "1441", "-1", "1.5", 1.5, "abc", "60m", "1e2", true, [], {}]) assert.throws(() => parseInterval(bad), /0\(끄기\) 또는 15~1440/);
assert.deepEqual([0, 30, 60, 120, 1440, 90].map(intervalLabel), ["꺼짐", "30분마다", "1시간마다", "2시간마다", "하루에 한 번", "90분마다"]);
ok("간격 값 확인과 표시");

const now = Date.parse("2026-12-10T12:00:00Z");
const ago = (ms) => timeAgo(new Date(now - ms).toISOString(), now);
assert.deepEqual([ago(10e3), ago(12 * 60e3), ago(3 * 3600e3), ago(3 * 86400e3)], ["방금", "12분 전", "3시간 전", "3일 전"]);
assert.equal(timeAgo(undefined, now), "알 수 없음");
ok("마지막 백업이 얼마나 됐는지 (방금 / N분 전 / N시간 전 / N일 전)");

// ---------- 슬래시 명령(스킬) ----------

const skill = (name) => {
  const text = fs.readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
  const [, head, body] = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  const meta = Object.fromEntries(head.split(/\r?\n/).map((l) => l.match(/^([\w-]+):\s*(.*)$/)).filter(Boolean).map(([, k, v]) => [k, v.replace(/^"(.*)"$/, "$1")]));
  return { meta, body };
};
const PREFIX = "mcp__plugin_tensei_tensei__";
const listed = execFileSync(process.execPath, [fileURLToPath(new URL("../bin/mcp-server.mjs", import.meta.url))], {
  input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n",
  encoding: "utf8",
});
const toolNames = JSON.parse(listed.trim()).result.tools.map((t) => t.name);

// /tensei: 대시보드만 연다. 입력했을 때만 (대화 중에 저절로 실행되지 않게)
const dash = skill("tensei");
assert.equal(dash.meta.name, "tensei");
assert.equal(dash.meta["disable-model-invocation"], "true");
assert.equal(dash.meta["allowed-tools"], `${PREFIX}tensei_open_dashboard`);
assert.match(dash.body, /tensei_open_dashboard/);
// /tensei:list: 예전 /tensei 의 내용. 자연어 요청으로도 불린다
const list = skill("list");
assert.equal(list.meta.name, "list");
assert.equal(list.meta["disable-model-invocation"], undefined);
assert.match(list.body, /tensei_list_sessions/);
assert.match(list.body, /tensei_restore_session/);
// /tensei:upload [제목]: 지금 세션 ID 를 MCP 도구에 넘긴다
const upl = skill("upload");
assert.equal(upl.meta.name, "upload");
assert.equal(upl.meta["argument-hint"], "[title]");
assert.equal(upl.meta["allowed-tools"], `${PREFIX}tensei_upload_session`);
assert.match(upl.body, /`sessionId`: `\$\{CLAUDE_SESSION_ID\}`/);
assert.match(upl.body, /\$ARGUMENTS/);
for (const s of [dash, upl]) for (const t of s.meta["allowed-tools"].split(/[\s,]+/)) assert.ok(t.startsWith(PREFIX) && toolNames.includes(t.slice(PREFIX.length)), `없는 MCP 도구: ${t}`);
ok("슬래시 명령: /tensei (대시보드, 입력할 때만), /tensei:list, /tensei:upload [제목] (지금 세션 ID 를 넘김)");

assert.equal(cleanTitle("  로그인\n버그\t수정  "), "로그인 버그 수정");
assert.equal(cleanTitle("x".repeat(200)).length, 80);
for (const v of ["", "   ", "\n", null, undefined, 42]) assert.equal(cleanTitle(v), null);
ok("세션 제목 정리 (줄바꿈·제어 문자 → 공백, 80자, 빈 제목은 없음)");

// 세션 제목: 붙인 제목 > /rename(custom-title) > Claude Code 제목(ai-title) > 요약(summary) > 첫 요청 > (제목 없음)
{
  const j = (...os) => os.map((o) => JSON.stringify(o)).join("\n") + "\n";
  const user = (content) => ({ type: "user", message: { role: "user", content } });
  const first = j({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } }, user("로그인  버그\n좀 봐줘"));
  assert.deepEqual(transcriptTitle(first, "S"), { title: "로그인 버그 좀 봐줘", source: "first-message" });
  assert.deepEqual(transcriptTitle(j(user("<local-command-stdout>x</local-command-stdout>")), "S"), { title: "(제목 없음)", source: "none" });
  assert.deepEqual(transcriptTitle(first + j({ type: "summary", summary: "예전 요약", leafUuid: "u" }), "S"), { title: "예전 요약", source: "summary" });
  const ai = first + j({ type: "ai-title", aiTitle: "AI 제목", sessionId: "S" }, { type: "summary", summary: "예전 요약" });
  assert.deepEqual(transcriptTitle(ai, "S"), { title: "AI 제목", source: "ai" });
  // /rename 은 마지막 것이 이긴다. 이어서 시작한(fork) 대화에 복사된 원래 세션의 제목보다 이 세션의 제목이 먼저
  const renamed = ai + j({ type: "custom-title", customTitle: "첫 이름", sessionId: "S" }, { type: "custom-title", customTitle: "  둘째\n이름 ", sessionId: "S" }, { type: "custom-title", customTitle: "부모 세션 이름", sessionId: "P" }, { type: "custom-title", customTitle: "", sessionId: "S" });
  assert.deepEqual(transcriptTitle(renamed, "S"), { title: "둘째 이름", source: "rename" });
  assert.deepEqual(transcriptTitle(j({ type: "custom-title", customTitle: "부모 세션 이름", sessionId: "P" }), "S"), { title: "부모 세션 이름", source: "rename" });
  // 대화 내용 안의 같은 글자(문자열로 이스케이프된 JSON)는 제목으로 보지 않는다
  assert.deepEqual(transcriptTitle(j(user('{"type":"custom-title","customTitle":"가짜"}')), "S").source, "first-message");
  // 붙인 제목은 다음 백업에서도 남고, 그 밖의 제목은 대화 기록에서 다시 정한다
  assert.deepEqual(resolveTitle("직접 붙인 제목", null, renamed, "S"), { title: "직접 붙인 제목", titleSource: "tensei" });
  assert.deepEqual(resolveTitle(null, { title: "직접 붙인 제목", titleSource: "tensei" }, renamed, "S"), { title: "직접 붙인 제목", titleSource: "tensei" });
  assert.deepEqual(resolveTitle(null, { title: "로그인 버그 좀 봐줘", titleSource: "first-message" }, renamed, "S"), { title: "둘째 이름", titleSource: "rename" });
  // titleSource 가 없는 예전 인덱스: 첫 요청과 같거나 (제목 없음) 이면 자동 제목, 다르면 사용자가 붙인 제목
  assert.deepEqual(resolveTitle(null, { title: "로그인 버그 좀 봐줘" }, renamed, "S"), { title: "둘째 이름", titleSource: "rename" });
  assert.deepEqual(resolveTitle(null, { title: "(제목 없음)" }, first, "S"), { title: "로그인 버그 좀 봐줘", titleSource: "first-message" });
  assert.deepEqual(resolveTitle(null, { title: "0.2 미리보기에서 붙인 제목" }, renamed, "S"), { title: "0.2 미리보기에서 붙인 제목", titleSource: "tensei" });
}
ok("세션 제목: 붙인 제목 > /rename > Claude Code 제목 > 요약 > 첫 요청, 붙인 제목만 다음 백업에도 남음, 예전 인덱스 호환");

// ---------- 이어받기 명령: 다른 PC가 올린 작업 폴더로 셸 명령을 만들지 않는다 ----------
{
  const id = "0f8e2c1a-1234-4abc-9def-0123456789ab";
  assert.deepEqual(resumeCommand("C:\\work\\R&D (x86)\\proj", id), { command: `cd "C:\\work\\R&D (x86)\\proj" && claude --resume ${id}` });
  for (const cwd of ['C:\\x" & calc & "', "C:\\a %PATH%", "/tmp/$(id)", "/tmp/`id`", "C:\\a !x!", "C:\\a\nb"]) {
    const r = resumeCommand(cwd, id);
    assert.equal(r.command, `claude --resume ${id}`, cwd);
    assert.equal(r.cwdUnsafe, true);
    assert.equal(r.cwdNoteCode, "CWD_UNSAFE");
    assert.match(r.cwdNote, /cd 를 넣지 않았습니다/);
  }
  assert.throws(() => resumeCommand("C:\\x", "-x; calc"), /세션 ID/);
}
ok("이어받기 명령: 셸이 해석하는 문자가 든 작업 폴더는 cd 없이, 세션 ID 는 형식 확인");

// ---------- GitLab 서버 주소: 호스트 이름만, 낯선 서버에는 그 서버용 토큰만 ----------
{
  assert.equal(checkHost("gitlab.example.com:8443"), "gitlab.example.com:8443");
  assert.equal(checkHost(undefined), undefined);
  for (const bad of ["gitlab.com@evil.example", "evil.example/x?", "evil.example#", "https://gitlab.com", "a b", "-x.com", "evil.example\\x"]) {
    assert.throws(() => checkHost(bad), /GitLab 서버 주소가 올바르지 않습니다/, bad);
  }
  const code = (o) => "tensei-secret:v1:" + Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.throws(() => parseConnectCode(code({ backend: "gitlab", repo: "a/b", host: "gitlab.com@evil.example", key: "k" })), /GitLab 서버 주소/);
  assert.equal(parseConnectCode(code({ backend: "gitlab", repo: "a/b", host: "GitLab.Corp.Example", key: "k" })).host, "gitlab.corp.example");

  const saved = { ...process.env };
  try {
    for (const k of ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"]) delete process.env[k];
    process.env.GITLAB_TOKEN = "gl-com";
    assert.equal(tokenSource("gitlab").source, "GITLAB_TOKEN");
    assert.equal(tokenSource("gitlab", "gitlab.com").source, "GITLAB_TOKEN");
    // 다른 서버에는 gitlab.com 용일 수 있는 GITLAB_TOKEN 을 보내지 않는다 (glab 로그인 토큰도 묻지 않는다)
    assert.equal(tokenSource("gitlab", "evil.example").source, null);
    process.env.GITLAB_HOST = "https://evil.example/";
    assert.equal(tokenSource("gitlab", "evil.example").source, "GITLAB_TOKEN");
    process.env.TENSEI_GITLAB_TOKEN = "dedicated";
    assert.deepEqual(tokenSource("gitlab", "other.example"), { source: "TENSEI_GITLAB_TOKEN", dedicated: true });
  } finally {
    for (const k of ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}
ok("GitLab 서버 주소는 호스트 이름만 받고, gitlab.com 이 아닌 서버에는 그 서버용 토큰만");

// ---------- 폴더 저장소: 키가 바뀌었으면 쓰기 전에 멈추고, 이미 쓴 것은 지운다 ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-"));
  try {
    const s = folderStore({ store: dir });
    let changed = false;
    const keyChanged = () => Object.assign(new Error("키가 바뀌었습니다"), { code: "KEY_CHANGED" });
    const b = s.batch({ beforeCommit: async () => { if (changed) throw keyChanged(); } });
    await b.put("machines/pcA/sessions/s1/0000.br.enc", Buffer.from("a"));
    await b.put("machines/pcA/sessions/s1/0001.br.enc", Buffer.from("b"));
    changed = true; // 다른 PC가 키를 바꿨다
    await assert.rejects(b.put("machines/pcA/index.json.enc", Buffer.from("i")), /키가 바뀌었습니다/);
    assert.deepEqual(await s.listAll("machines"), [], "키가 바뀐 뒤에 이 묶음이 쓴 파일이 남음");
    // commit 때 바뀐 것을 알아도 마찬가지
    changed = false;
    const b2 = s.batch({ beforeCommit: async () => { if (changed) throw keyChanged(); } });
    await b2.put("machines/pcA/index.json.enc", Buffer.from("i"));
    changed = true;
    await assert.rejects(b2.commit(), /키가 바뀌었습니다/);
    assert.deepEqual(await s.listAll("machines"), []);
    // 다른 오류로 멈추면 지우지 않는다 (이어서 올릴 때 다시 쓴다)
    const b3 = s.batch({ beforeCommit: async () => { if (changed) throw new Error("표식을 읽지 못했습니다"); } });
    changed = false;
    await b3.put("machines/pcA/sessions/s1/0000.br.enc", Buffer.from("a"));
    changed = true;
    await assert.rejects(b3.commit(), /표식/);
    assert.equal((await s.listAll("machines")).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
ok("폴더 저장소: 파일마다 쓰기 전에 키 표식 확인, 키가 바뀌었으면 이 묶음이 쓴 파일을 지움");

// ---------- 지우기 요청 확인 (대시보드): 경로 탈출이 되는 이름은 받지 않고, 확인 값이 같아야 한다 ----------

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
ok("대시보드 지우기 요청: 이름 형식(경로 탈출 막음)과 확인 값(그대로 다시 보낸 이름)을 확인");

// ---------- 폴더 저장소: 지운 뒤 빈 폴더는 저장소 폴더까지 치운다 (저장소 폴더 자체와 다른 파일은 그대로) ----------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-rm-"));
  try {
    const s = folderStore({ store: dir });
    await s.writeBatch([{ path: "machines/pcA/sessions/s1/0000.br.enc", buf: Buffer.from("a") }, { path: "machines/pcA/index.json.enc", buf: Buffer.from("i") }]);
    await s.remove("machines/pcA/sessions/s1/0000.br.enc");
    assert.ok(!fs.existsSync(path.join(dir, "machines", "pcA", "sessions")), "빈 세션 폴더가 남음");
    assert.ok(fs.existsSync(path.join(dir, "machines", "pcA", "index.json.enc")));
    await s.remove("machines/pcA/index.json.enc");
    assert.ok(!fs.existsSync(path.join(dir, "machines")) && fs.existsSync(dir), "저장소 폴더까지 지움 또는 빈 폴더가 남음");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
ok("폴더 저장소: 지운 뒤 비게 된 폴더도 치움 (저장소 폴더는 그대로)");

// ---------- 오류의 고정 코드: 대시보드가 고른 언어로 보여 줄 수 있게 (문구는 지금 언어, 여기서는 고정한 한국어) ----------
{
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
}
ok("오류의 고정 코드: 대시보드용 code·params 를 붙이고, 문구는 지금 언어로");

// ---------- 대시보드 서버의 오류 화면 (404 / 403 / 500) ----------

{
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
}
ok("대시보드 서버의 오류 화면: 브라우저 언어(한국어·영어, 기본 영어), 스크립트 없는 CSP, 바깥 값 이스케이프");

// ---------- 대시보드 상단바의 계정 사진 ----------

{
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
}
ok("계정 사진: 허용한 출처의 https 주소만, CSP img-src 도 같은 출처만, GitHub/GitLab 에 닿지 않거나 토큰이 없어도 저장소 주인으로 대신");

// ---------- 메시지 언어 ----------
{
  // 문구 사전: 두 언어의 key 가 같고, 빠진 key 는 영어로, 없는 key 는 key 그대로. 던지지 않는다.
  assert.deepEqual(Object.keys(MESSAGES.ko).sort(), Object.keys(MESSAGES.en).sort(), "언어마다 key 가 같아야 함");
  MESSAGES.ko["test.onlyEn"] = undefined;
  MESSAGES.en["test.onlyEn"] = "only {x}";
  MESSAGES.ko["test.broken"] = () => {
    throw new Error("x");
  };
  MESSAGES.en["test.broken"] = "fallback";
  assert.equal(t("test.onlyEn", { x: "en" }, "ko"), "only en");
  assert.equal(t("test.broken", {}, "ko"), "fallback");
  assert.equal(t("no.such.key", {}, "ko"), "no.such.key");
  assert.equal(t("interval.hours", { n: 2 }, "fr"), "every 2 hours", "지원하지 않는 언어는 영어");
  assert.equal(t("upload.named", null, "en"), " · title '{title}'", "값이 없으면 자리 그대로");
  for (const k of ["test.onlyEn", "test.broken"]) delete MESSAGES.ko[k], delete MESSAGES.en[k];
  // 모든 문구가 빈 값으로도 던지지 않고 글자를 낸다
  for (const lang of ["en", "ko"]) for (const k of Object.keys(MESSAGES.en)) assert.equal(typeof t(k, {}, lang), "string");
  assert.equal(t("interval.hours", { n: 1 }, "en"), "every hour");
  assert.equal(t("age.minutes", { n: 1 }, "en"), "1 minute ago");
  assert.equal(t("age.minutes", { n: 5 }, "ko"), "5분 전");

  for (const [v, want] of [["ko", "ko"], ["ko-KR", "ko"], ["ko_KR.UTF-8", "ko"], ["Korean", "ko"], ["한국어", "ko"], ["en", "en"], ["en_US.UTF-8", "en"], ["English", "en"], ["japanese", null], ["fr-FR", null], ["", null], [undefined, null], ["kor", null]]) {
    assert.equal(normalizeLang(v), want, String(v));
  }

  // 오류는 문구 열쇠를 남겨, 다른 언어로 다시 만들 수 있다 (백그라운드 업로드의 오류를 다음 턴의 훅이 알릴 때)
  const e = coded("TITLE_TOO_LONG", "err.titleTooLong", { max: 80 });
  assert.equal(e.message, "제목은 80자까지 쓸 수 있습니다.");
  assert.deepEqual(e.params, { max: 80 }, "대시보드로 가는 params 는 그대로");
  setLang("en");
  assert.equal(describe(e), "A title can be at most 80 characters.");
  assert.equal(describe(new Error("plain")), "plain");
  // 직접 올리기 결과 한 줄: 결과에 남은 열쇠로 지금 언어의 문구를
  const cfg = { backend: "folder", store: os.tmpdir() };
  assert.match(uploadMessage(cfg, "s1", { status: "uploaded", written: 2, label: "L", meta: { messages: 1 } }, "T"), /^✓ tensei: uploaded the conversation so far to the store \(L · 1 message · title 'T'\)$/);
  assert.match(uploadMessage(cfg, "s1", { status: "error", message: "제목은 80자까지 쓸 수 있습니다.", msg: e.msg }), /^tensei: backup failed — A title can be at most 80 characters\. \(log: /);
  assert.match(uploadMessage(cfg, "s1", { status: "machine-deleted", message: "x", msg: { key: "help.machineDeleted", params: { machine: "pcA" } } }), /^⚠ tensei: This PC's backups were deleted/);
  setLang("ko");
  assert.match(uploadMessage(cfg, "s1", { status: "error", message: "x", msg: e.msg }), /^tensei: 백업 실패 — 제목은 80자까지/);
  delete process.env.TENSEI_LANG;
  setLang("ko");

  // 글의 언어: 한글이 많으면 한국어 (코드·경로·주소는 빼고 센다), 아니면 영어, 글자가 없으면 모름
  assert.equal(textLang(["이 테스트를 고쳐 줘"]), "ko");
  assert.equal(textLang(["`lib/uploader.mjs` 의 hookStop 함수 고쳐 줘"]), "ko");
  assert.equal(textLang(["C:\\Users\\me\\project\\src\\index.ts 열어 봐"]), "ko");
  assert.equal(textLang(["Please fix the failing test"]), "en");
  assert.equal(textLang(["fix this:\n```\nconst 한글 = '안녕하세요 반갑습니다 여러분';\n```"]), "en", "코드 블록 안의 한글은 세지 않음");
  assert.equal(textLang(["1234 !!", ""]), null);

  // 대화 기록: 사용자가 직접 쓴 요청만, 끝에서부터. 도구 결과·메타·명령 줄은 건너뛴다. 큰 도구 결과 줄이 있어도 끝부분만 읽는다.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-lang-unit-"));
  try {
    const L = (o) => JSON.stringify(o) + "\n";
    const user = (content, extra = {}) => L({ type: "user", message: { role: "user", content }, ...extra });
    const tr = path.join(dir, "s.jsonl");
    fs.writeFileSync(
      tr,
      user("첫 요청은 한국어") +
        user([{ type: "tool_result", tool_use_id: "a", content: "English tool output ".repeat(20000) }]) +
        L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Sure, I will do it in English" }] } }) +
        user("Caveat: the messages below were generated by the user while running local commands.", { isMeta: true }) +
        user("<command-name>/tensei:upload</command-name>") +
        user([{ type: "text", text: "두 번째 요청" }]) +
        user("[Request interrupted by user]"),
    );
    assert.deepEqual(recentPrompts(tr), ["두 번째 요청", "첫 요청은 한국어"]);
    const claudeHome = path.join(dir, "claude");
    const cwd = path.join(dir, "proj");
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });
    const managed = path.join(dir, "managed.json");
    const base = { claudeHome, cwd, transcriptPath: tr, session: true };
    const env = { ...process.env };
    process.env.TENSEI_MANAGED_SETTINGS = managed;
    for (const k of ["TENSEI_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) delete process.env[k];
    try {
      const r = (o = {}) => {
        const x = resolveLang({ ...base, ...o });
        return `${x.lang}:${x.source}`;
      };
      // 3. 대화 기록
      assert.equal(r(), "ko:transcript");
      const enTr = path.join(dir, "e.jsonl");
      fs.writeFileSync(enTr, user("첫 요청은 한국어였지만") + user("now I write in English, please continue") + user("and keep going with the refactor"));
      assert.equal(r({ transcriptPath: enTr }), "en:transcript", "최근 요청이 영어면 영어");
      // 대화 기록이 없거나 사용자가 쓴 요청이 없으면: 세션 안(훅·MCP)은 영어, 세션 밖 CLI 는 OS 언어
      const cmdOnly = path.join(dir, "c.jsonl");
      fs.writeFileSync(cmdOnly, user("<command-name>/clear</command-name>"));
      process.env.LANG = "ko_KR.UTF-8";
      assert.equal(r({ transcriptPath: cmdOnly }), "en:default");
      assert.equal(r({ transcriptPath: path.join(dir, "none.jsonl") }), "en:default");
      // 4. OS 언어: LC_ALL > LC_MESSAGES > LANG, C·POSIX 는 건너뜀, 지원하지 않으면 영어
      assert.equal(r({ transcriptPath: null, session: false }), "ko:os");
      process.env.LC_MESSAGES = "en_US.UTF-8";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os");
      process.env.LC_ALL = "ja_JP.UTF-8";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os", "지원하지 않는 OS 언어는 영어");
      process.env.LC_ALL = "C";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os", "C 는 건너뛰고 LC_MESSAGES");
      for (const k of ["LC_ALL", "LC_MESSAGES", "LANG"]) delete process.env[k];
      // 2. Claude Code 의 language: 사용자 < 프로젝트 < 프로젝트 로컬 < 관리 설정. 대화 기록보다 먼저. 지원하지 않는 언어는 영어.
      fs.writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({ language: "english" }));
      assert.equal(r(), "en:claude", "사용자 설정의 language 가 대화 내용보다 먼저");
      fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ language: "Korean" }));
      assert.equal(r(), "ko:claude", "프로젝트 설정이 사용자 설정보다 먼저");
      fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ language: "japanese" }));
      assert.equal(r(), "en:claude", "프로젝트 로컬 설정이 먼저, 지원하지 않는 언어는 영어");
      fs.writeFileSync(managed, JSON.stringify({ language: "한국어" }));
      assert.equal(r(), "ko:claude", "관리 설정이 가장 먼저");
      fs.writeFileSync(managed, "{ 깨진 JSON");
      assert.equal(r(), "en:claude", "읽지 못하는 설정 파일은 건너뜀");
      // 1. tensei 설정, 0. TENSEI_LANG
      assert.equal(r({ setting: "ko" }), "ko:config");
      assert.equal(r({ setting: "auto" }), "en:claude");
      process.env.TENSEI_LANG = "en";
      assert.equal(r({ setting: "ko" }), "en:env");
      process.env.TENSEI_LANG = "fr";
      assert.equal(r({ setting: "ko" }), "ko:config", "알 수 없는 TENSEI_LANG 은 건너뜀");
    } finally {
      for (const k of ["TENSEI_MANAGED_SETTINGS", "TENSEI_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.env.TENSEI_LANG = "ko";
}
ok("메시지 언어: tensei 설정 → Claude Code language → 최근 요청(한글이 많으면 한국어) → OS 언어(CLI 만) → 영어, 빠진 문구는 영어로");

console.log("\n단위 테스트 통과");
