// 창을 띄우지 않고 확인할 수 있는 단위 테스트. 실행: node test/unit.mjs
import "./unit-env.mjs";
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ERROR_PAGE_CSP, deleteRequest, errorBody, errorPage, pageHeaders, pickLang, terminalCommand } from "../lib/ui-server.mjs";
import os from "node:os";
import path from "node:path";
import { PREVIEW_TURNS, backup, cleanDevice, thisDevice, cleanRenames, cleanSettings, cleanTitle, cleanTomb, getMachineSettings, intervalLabel, listMachines, loadConfig, parseConnectCode, parseInterval, previewLocalFile, previewTurns, rekey, resolveTitle, resumeCommand, saveInterval, setMachineSettings, setup, shownTitle, timeAgo, transcriptTitle, renameMachine, deleteMachine, deleteSession, listSessions, restore, getBaton, followRename, loadState } from "../lib/core.mjs";
import { WORKER_LOCK, acquireLock, cleanLockInfo, isStoreName, lockHolder } from "../lib/local.mjs";
import { cleanConfigFile } from "../lib/core/config.mjs";
import { cleanProgress, cleanState, cleanUploadState } from "../lib/core/state.mjs";
import { cleanSchedule, cleanScheduleEntry } from "../lib/upload/schedule.mjs";
import { cleanQueueEntry } from "../lib/upload/queue.mjs";
import { cleanTokens } from "../lib/stores/tokens.mjs";
import { accountFrom, accountInfo, changeToken, checkHost, folderStore, safeUrl, tokenSource } from "../lib/stores.mjs";
import { startMockForge } from "./mock-forge.mjs";
import { MESSAGES, describe, normalizeLang, recentPrompts, resolveLang, setLang, t, textLang } from "../lib/i18n.mjs";
import { coded } from "../lib/errors.mjs";
import { changeStore, pendingEntries, queueLocalSessions, setIntervalMinutes, syncSettings, uploadMessage, uploadNow } from "../lib/uploader.mjs";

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
    assert.deepEqual(tokenSource("gitlab", "other.example"), { source: "TENSEI_GITLAB_TOKEN", dedicated: true, saved: false, last4: "ated" });
    process.env.TENSEI_GITLAB_TOKEN = "short";
    assert.equal(tokenSource("gitlab", "other.example").last4, null, "짧은 토큰은 끝 4글자도 보이지 않음");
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
for (const name of ["__proto__", "constructor", "prototype"]) {
  assert.throws(() => deleteRequest({ machine: name, confirm: name }, "machine"), undefined, name);
  assert.throws(() => deleteRequest({ machine: "pcA", sessionId: name, confirm: name }, "session"), undefined, name);
}
ok("대시보드 지우기 요청: 이름 형식(경로 탈출 막음)과 확인 값(그대로 다시 보낸 이름)을 확인");

// ---------- 저장소의 삭제 기록에 든 __proto__ 등은 버리고, Object.prototype 을 건드리지 않는다 ----------
{
  for (const v of ["pcA", "s-1_x.y", "0f8e2c1a-1234"]) assert.ok(isStoreName(v), v);
  for (const v of ["", ".", "..", "__proto__", "constructor", "prototype", "a/b", "a b", "a:b", 42, null]) assert.ok(!isStoreName(v), String(v));
  const planted = JSON.parse('{"v":1,"sessions":{"__proto__":{"polluted":"yes","NODE_OPTIONS":"--require=x"},"pcA":{"__proto__":"x","s1":"2026-12-10T00:00:00Z","constructor":"y"}},"machines":{"__proto__":"z","prototype":"w","pcB":"2026-12-10T00:00:00Z"}}');
  const t = cleanTomb(planted);
  assert.equal({}.polluted, undefined, "Object.prototype 이 바뀜");
  assert.equal({}.NODE_OPTIONS, undefined, "Object.prototype 이 바뀜");
  assert.deepEqual(Object.keys(t.sessions), ["pcA"]);
  assert.deepEqual(Object.keys(t.sessions.pcA), ["s1"]);
  assert.deepEqual(Object.keys(t.machines), ["pcB"]);
  assert.equal(JSON.stringify(t), '{"v":1,"sessions":{"pcA":{"s1":"2026-12-10T00:00:00Z"}},"machines":{"pcB":"2026-12-10T00:00:00Z"}}');
  ok("삭제 기록: __proto__·constructor·prototype 이름은 버리고 프로토타입 오염 없음");
}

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
  // 제목 없음: 저장소에는 "(제목 없음)" 그대로, 보여 줄 때만 지금 언어로 (예전 인덱스에는 titleSource 가 없다)
  assert.equal(shownTitle({ title: "(제목 없음)", titleSource: "none" }), "(no title)");
  assert.equal(shownTitle({ title: "(제목 없음)" }), "(no title)");
  assert.equal(shownTitle({ title: "로그인 버그", titleSource: "rename" }), "로그인 버그");
  setLang("ko");
  assert.equal(shownTitle({ title: "(제목 없음)", titleSource: "none" }), "(제목 없음)");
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

// ---------- 대화 미리보기: 사람의 말과 Claude 의 답·도구만, 이어지는 Claude 줄은 한 차례로 ----------
{
  const L = (o) => JSON.stringify(o);
  const ai = (...content) => L({ type: "assistant", message: { role: "assistant", content } });
  const lines = [
    L({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } }),
    L({ type: "user", isMeta: true, message: { role: "user", content: "메타" } }),
    L({ type: "user", message: { role: "user", content: "로그인 고쳐줘" }, timestamp: "2026-01-01T00:00:00Z" }),
    ai({ type: "thinking", thinking: "속생각" }),
    ai({ type: "text", text: "볼게요" }),
    ai({ type: "tool_use", name: "Read", input: { file_path: "C:\\app\\login\\page.tsx" } }),
    L({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "파일 내용" }] } }),
    ai({ type: "tool_use", name: "Bash", input: { command: "npm   test", description: "테스트" } }, { type: "text", text: "고쳤습니다" }),
    L({ type: "assistant", isSidechain: true, message: { role: "assistant", content: [{ type: "text", text: "서브에이전트" }] } }),
    L({ type: "api-request-blob", message: { role: "assistant", content: [{ type: "text", text: "요청 사본" }] } }),
    L({ type: "user", message: { role: "user", content: [{ type: "text", text: "<system-reminder>x</system-reminder>" }, { type: "text", text: "고마워" }] } }),
    "{깨진 줄",
  ].join("\n");
  assert.deepEqual(previewTurns(lines), [
    { role: "user", text: "로그인 고쳐줘", tools: [], at: "2026-01-01T00:00:00Z" },
    { role: "assistant", text: "볼게요\n\n고쳤습니다", tools: [{ name: "Read", detail: "page.tsx" }, { name: "Bash", detail: "npm test" }], at: null },
    { role: "user", text: "고마워", tools: [], at: null },
  ]);
  // 앞이 잘린 글은 첫 줄(반쪽)을 버린다
  assert.equal(previewTurns(`{"type":"user","message":{"content":"반쪽\n${lines}`, { partial: true }).length, 3);
  // 최근 것만, 긴 글은 자른다
  const many = Array.from({ length: PREVIEW_TURNS + 5 }, (_, i) => L({ type: "user", message: { role: "user", content: `질문 ${i}` } })).join("\n");
  const got = previewTurns(many);
  assert.equal(got.length, PREVIEW_TURNS);
  assert.equal(got.at(-1).text, `질문 ${PREVIEW_TURNS + 4}`);
  assert.ok(previewTurns(L({ type: "user", message: { content: "가".repeat(5000) } }))[0].text.length <= 1201);
  // 이 PC의 대화 기록 파일: 끝부분만 읽는다
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-preview-"));
  try {
    const f = path.join(dir, "s.jsonl");
    fs.writeFileSync(f, lines);
    assert.deepEqual(previewLocalFile(f), { turns: previewTurns(lines), source: "local" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
ok("대화 미리보기: 도구 결과·생각·서브에이전트·태그 글은 빼고 최근 차례만");

// ---------- 토큰 바꾸기 (대시보드 POST /api/token) ----------
// 가짜 GitHub/GitLab(test/mock-forge.mjs)과 임시 HOME(test/unit-env.mjs) 에서만. 진짜 저장소·토큰은 쓰지 않는다.

{
  const forge = await startMockForge();
  const tokensFile = path.join(process.env.TENSEI_HOME, "tokens.json");
  const envKeys = ["TENSEI_GITHUB_API", "TENSEI_GITLAB_API", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  // 오류가 던져지는지, 그 코드와 값, 그리고 문구·값 어디에도 토큰이 없는지
  const rejects = async (p, code, secret) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${code} 가 나야 하는데 통과함`);
    assert.equal(err.code, code, err.message);
    if (secret) assert.ok(!JSON.stringify({ m: err.message, p: err.params, msg: err.msg }).includes(secret), "오류에 토큰이 들어감");
    return err;
  };
  try {
    for (const k of envKeys) delete process.env[k];
    Object.assign(process.env, { TENSEI_GITHUB_API: `${forge.base}/gh`, TENSEI_GITLAB_API: `${forge.base}/gl/api/v4`, TENSEI_GITHUB_TOKEN: "gh-env-dedicated", GITLAB_TOKEN: "gl-env-token" });
    forge.repos.set("me/tensei-sessions", { private: true, files: new Map(), head: null });
    const gh = { backend: "github", machine: "pcA", repo: "me/tensei-sessions" };
    const gl = { backend: "gitlab", machine: "pcA", repo: "me/tensei-sessions" };

    // 요청 형식: 저장소 종류, 빈 토큰, 헤더에 넣을 수 없는 값 (네트워크 없이 거절)
    const before = forge.stats.requests;
    await rejects(changeToken(gh, { backend: "folder", token: "gh-other-token" }), "BACKEND_INVALID");
    await rejects(changeToken(gh, { token: "gh-other-token" }), "BACKEND_INVALID");
    for (const bad of [undefined, "", "   ", 42]) await rejects(changeToken(gh, { backend: "github", token: bad }), "TOKEN_EMPTY");
    for (const bad of ["short", "gh other token", "gh-other\ntoken", "토큰토큰토큰토큰", "x".repeat(1025)]) await rejects(changeToken(gh, { backend: "github", token: bad }), "TOKEN_INVALID", bad.trim());
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-other-token", host: "gitlab.com@evil.example" }), "GITLAB_HOST_INVALID");
    assert.equal(forge.stats.requests, before, "형식이 틀린 토큰을 GitHub/GitLab 에 보냄");

    // GitHub: 틀린 토큰(401), 읽기만 되는 토큰, 저장소가 안 보이는 토큰은 저장하지 않는다
    const bad = await rejects(changeToken(gh, { backend: "github", token: "gh-wrong-token" }), "TOKEN_INVALID", "gh-wrong-token");
    assert.deepEqual(bad.params, { backend: "github", status: 401 });
    const nw = await rejects(changeToken(gh, { backend: "github", token: "gh-read-token" }), "TOKEN_NO_WRITE", "gh-read-token");
    assert.deepEqual(nw.params, { backend: "github", repo: "me/tensei-sessions" });
    await rejects(changeToken({ ...gh, repo: "me/missing" }, { backend: "github", token: "gh-other-token" }), "TOKEN_NO_WRITE");
    assert.ok(!fs.existsSync(tokensFile), "확인에 실패했는데 저장함");
    assert.deepEqual(tokenSource("github"), { source: "TENSEI_GITHUB_TOKEN", dedicated: true, saved: false, last4: "ated" });

    // 쓸 수 있는 토큰: 저장하고, 환경 변수(TENSEI_GITHUB_TOKEN 까지)보다 먼저 쓴다. 응답에는 끝 4글자만.
    const r = await changeToken(gh, { backend: "github", token: "  gh-other-token  " });
    assert.equal(r.user.login, "other");
    assert.equal(r.same, true);
    assert.deepEqual(r.token, { source: "tensei", dedicated: true, saved: true, last4: "oken" });
    assert.deepEqual(tokenSource("github"), { source: "tensei", dedicated: true, saved: true, last4: "oken" });
    assert.deepEqual((await accountInfo(gh, { timeoutMs: 3000 })).login, "other", "저장한 토큰으로 계정을 묻지 않음");
    const file = JSON.parse(fs.readFileSync(tokensFile, "utf8"));
    assert.deepEqual(Object.keys(file), ["github"]);
    assert.equal(file.github.token, "gh-other-token", "앞뒤 공백을 지우지 않음");
    if (process.platform !== "win32") assert.equal(fs.statSync(tokensFile).mode & 0o777, 0o600, "토큰 파일을 다른 사용자가 읽을 수 있음");
    assert.ok(!fs.readdirSync(process.env.TENSEI_HOME).some((f) => f.includes(".tmp-")), "임시 파일이 남음");

    // 설정한 저장소와 다른 곳(여기선 GitLab)의 토큰은 누구인지만 확인하고 저장한다. 저장소 종류·서버마다 따로 둔다.
    const other = await changeToken(gh, { backend: "gitlab", token: "gl-read-token" });
    assert.equal(other.same, false);
    assert.equal(tokenSource("gitlab").source, "tensei");
    assert.equal(tokenSource("gitlab", "corp.example").source, null, "gitlab.com 에 저장한 토큰을 다른 서버에 씀");
    assert.equal(tokenSource("github").last4, "oken", "다른 저장소 종류의 토큰을 덮어씀");
    await changeToken(gh, { backend: "gitlab", token: "gl-other-token", host: "Corp.Example" });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(tokensFile, "utf8"))).sort(), ["github", "gitlab:corp.example", "gitlab:gitlab.com"]);
    assert.equal(tokenSource("gitlab", "corp.example").source, "tensei");

    // GitLab 저장소: 권한 수준(Developer 이상)과 토큰 범위(api)가 있어야 저장한다. 실패하면 저장한 토큰은 그대로다.
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-read-token" }), "TOKEN_NO_WRITE", "gl-read-token");
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-readscope-token" }), "TOKEN_NO_WRITE", "gl-readscope-token");
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-wrong-token" }), "TOKEN_INVALID", "gl-wrong-token");
    assert.equal(JSON.parse(fs.readFileSync(tokensFile, "utf8"))["gitlab:gitlab.com"].token, "gl-read-token", "실패했는데 저장한 토큰이 바뀜");
    const g = await changeToken(gl, { backend: "gitlab", token: "gl-other-token", host: "gitlab.com" });
    assert.deepEqual([g.same, g.user.username, g.token.last4], [true, "other", "oken"]);

    // GitHub/GitLab 에 닿지 않으면 네트워크 오류. 저장한 토큰은 그대로다.
    const snapshot = fs.readFileSync(tokensFile, "utf8");
    process.env.TENSEI_GITHUB_API = "http://127.0.0.1:9";
    await rejects(changeToken(gh, { backend: "github", token: "gh-token-unreachable" }), "NETWORK_ERROR", "gh-token-unreachable");
    assert.equal(fs.readFileSync(tokensFile, "utf8"), snapshot);

    // 깨진 tokens.json 은 없는 것으로 (환경 변수로 돌아간다)
    fs.writeFileSync(tokensFile, "{not json");
    assert.equal(tokenSource("github").source, "TENSEI_GITHUB_TOKEN");
    fs.writeFileSync(tokensFile, JSON.stringify({ github: { token: "bad\ntoken-value" } }));
    assert.equal(tokenSource("github").source, "TENSEI_GITHUB_TOKEN", "헤더에 넣을 수 없는 저장 값을 씀");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tokensFile, { force: true });
    await forge.close();
  }
}
ok("토큰 바꾸기: 형식·틀린 토큰·쓰기 권한 확인 뒤 저장(0600), 환경 변수보다 먼저, 저장소 종류·서버별, 응답·오류에 토큰 없음");

// ---------- 저장소 바꾸기 (POST /api/store → uploader.changeStore) ----------
// 임시 HOME(test/unit-env.mjs)과 임시 폴더 저장소에서만. 업로드 프로세스는 띄우지 않는다 (startAutoBackup 은 부르지 않음).
{
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-store-"));
  const envKeys = ["TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO", "TENSEI_MACHINE", "TENSEI_CLAUDE_HOME"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const H = process.env.TENSEI_HOME;
  const rejects = async (p, code) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${code} 가 나야 하는데 통과함`);
    assert.equal(err.code, code, err.message);
    assert.ok(err.message);
    return err;
  };
  // 폴더 저장소 안의 파일과 내용 (예전 저장소가 그대로인지 보려고)
  const snap = (dir) =>
    JSON.stringify(
      fs.readdirSync(dir, { recursive: true })
        .map((f) => String(f))
        .filter((f) => fs.statSync(path.join(dir, f)).isFile())
        .sort()
        .map((f) => [f, fs.readFileSync(path.join(dir, f)).toString("base64")]),
    );
  const keyFile = path.join(H, "key");
  const readKey = () => fs.readFileSync(keyFile, "utf8").trim();
  const configFile = path.join(H, "config.json");
  const queueNames = () => (fs.existsSync(path.join(H, "queue")) ? fs.readdirSync(path.join(H, "queue")).filter((f) => f.endsWith(".json")).sort() : []);
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const storeA = path.join(T, "storeA"), storeB = path.join(T, "storeB");

    // 설정하기 전에는 바꿀 저장소가 없다
    await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "NOT_CONFIGURED");

    await setup({ machine: "pcU", backend: "folder", store: storeA });
    fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, "utf8")), interval: 30, lang: "en" }));
    const keyA = readKey();
    // 대화 기록: 두 폴더에 세 세션, 그 가운데 하나(dup)는 두 폴더에 (더 최근 것을 올린다). 세션 ID 형식이 아닌 이름은 뺀다.
    const proj = (d, id, text, mtime) => {
      const f = path.join(T, ".claude", "projects", d, `${id}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      if (mtime) fs.utimesSync(f, mtime, mtime);
      return f;
    };
    proj("C--work", "u1", "하나");
    proj("C--work", "dup", "예전 것", new Date(Date.now() - 3600 * 1000));
    const newer = proj("D--other", "dup", "최근 것");
    proj("D--other", "u2", "둘");
    fs.writeFileSync(path.join(T, ".claude", "projects", "D--other", "bad name.jsonl"), "{}\n");
    fs.writeFileSync(path.join(T, ".claude", "projects", "stray.txt"), "폴더가 아님");
    const beforeA = snap(storeA);
    const cfgBefore = fs.readFileSync(configFile, "utf8");

    // 요청 형식·환경 변수 (아무것도 바꾸지 않는다)
    await rejects(changeStore(loadConfig(), null), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), {}), "BACKEND_INVALID");
    await rejects(changeStore(loadConfig(), { backend: "dropbox", store: storeB }), "BACKEND_INVALID");
    await rejects(changeStore(loadConfig(), { backend: "folder", store: 42 }), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), { backend: "github", repo: ["x"] }), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), { backend: "folder" }), "FOLDER_REQUIRED");
    await rejects(changeStore(loadConfig(), { backend: "gitlab", repo: "me/x", host: "gitlab.com@evil.example" }), "GITLAB_HOST_INVALID");
    process.env.TENSEI_STORE = storeA;
    const envErr = await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "STORE_ENV");
    assert.deepEqual(envErr.params, { name: "TENSEI_STORE" });
    delete process.env.TENSEI_STORE;

    // 올리는 중(업로드 잠금)이면 기다리지 않고 BUSY
    const lock = await acquireLock(WORKER_LOCK);
    const t0 = Date.now();
    try {
      await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "BUSY");
    } finally {
      lock.release();
    }
    assert.ok(Date.now() - t0 < 3000, "업로드가 끝나기를 기다림");
    assert.equal(fs.readFileSync(configFile, "utf8"), cfgBefore, "거절했는데 설정이 바뀜");
    assert.equal(readKey(), keyA);
    assert.ok(!fs.existsSync(storeB), "거절했는데 새 저장소를 만듦");
    assert.deepEqual(queueNames(), []);

    // 바꾸기: 같은 컴퓨터 이름, 비어 있는 새 저장소라 새 키 (예전 키는 옆에 남김), 간격·언어 그대로, 대화 기록은 모두 대기열에
    const r = await changeStore(loadConfig(), { backend: "folder", store: storeB, machine: "ignored", key: "ignored-key" });
    assert.equal(r.machine, "pcU");
    assert.equal(r.encrypted, true);
    assert.equal(r.createdKey, true);
    assert.equal(r.queued, 3);
    const cfg = loadConfig();
    assert.deepEqual([cfg.machine, cfg.backend, cfg.store, cfg.interval, cfg.lang], ["pcU", "folder", path.resolve(storeB), 30, "en"]);
    assert.notEqual(cfg.key, keyA, "예전 저장소의 키를 그대로 씀");
    assert.notEqual(cfg.key, "ignored-key");
    const aside = fs.readdirSync(H).filter((f) => f.startsWith("key.unused-"));
    assert.equal(aside.length, 1, "예전 키를 남기지 않음");
    assert.equal(fs.readFileSync(path.join(H, aside[0]), "utf8").trim(), keyA);
    assert.ok(fs.existsSync(path.join(storeB, "tensei-key.json")), "새 저장소에 키 표식이 없음");
    assert.equal(snap(storeA), beforeA, "예전 저장소가 바뀜");
    assert.deepEqual(queueNames(), ["dup.json", "u1.json", "u2.json"]);
    const q = JSON.parse(fs.readFileSync(path.join(H, "queue", "dup.json"), "utf8"));
    assert.equal(q.transcriptPath, newer, "같은 세션의 예전 기록을 고름");
    assert.equal(q.want, undefined, "자동 백업 간격을 건너뛰라는 요청이 붙음");
    assert.deepEqual(pendingEntries(cfg).map((e) => e.sessionId).sort(), ["dup", "u1", "u2"]);

    // 같은 저장소로 다시: 그 저장소의 키를 그대로 쓴다 (새 키를 만들지 않는다)
    const k = cfg.key;
    const again = await changeStore(loadConfig(), { backend: "folder", store: storeB });
    assert.equal(again.createdKey, false);
    assert.equal(loadConfig().key, k);
    assert.equal(fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")).length, 1);

    // 다른 키를 쓰는 저장소(예전 저장소 A): 연결 코드가 필요하다고 멈추고, 아무것도 바꾸지 않는다
    const cfgB = fs.readFileSync(configFile, "utf8");
    const back = await rejects(changeStore(loadConfig(), { backend: "folder", store: storeA }), "CONNECT_CODE_REQUIRED");
    assert.deepEqual(back.params, { machines: [] });
    assert.equal(fs.readFileSync(configFile, "utf8"), cfgB);
    assert.equal(readKey(), k);
    assert.equal(snap(storeA), beforeA, "예전 저장소가 바뀜");

    // 대화 기록 폴더가 없으면 0개
    assert.equal(queueLocalSessions({ claudeHome: path.join(T, "none") }), 0);
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "state.json", "queue"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
}
ok("저장소 바꾸기: 같은 이름·새 키(예전 키 남김)·예전 저장소 그대로·대화 기록 모두 대기열, BUSY·형식·환경 변수·다른 키의 저장소는 거절");

// ---------- PC의 운영체제·홈 폴더 (index.device) ----------
{
  assert.deepEqual(thisDevice(), { platform: process.platform, home: os.homedir() });
  assert.deepEqual(cleanDevice(undefined), { platform: null, home: null }, "예전 PC(기록 없음)는 null");
  assert.deepEqual(cleanDevice({ platform: "darwin", home: "/Users/x" }), { platform: "darwin", home: "/Users/x" });
  assert.deepEqual(cleanDevice({ platform: 3, home: "" }), { platform: null, home: null }, "형식이 틀린 값은 null");
  assert.deepEqual(cleanDevice("x"), { platform: null, home: null });
  console.log("✓ PC의 운영체제·홈 폴더: thisDevice, 예전·깨진 기록은 null");
}

// ---------- PC마다의 백업 설정 (GET/POST /api/machine-settings, GET /api/machines 의 interval) ----------
// 임시 HOME(test/unit-env.mjs)과 임시 폴더 저장소에서만. 이 PC는 pcU (HOME 의 설정), 다른 PC pcO 는 설정 객체만 바꿔 흉내 낸다.
{
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-settings-"));
  const envKeys = ["TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO", "TENSEI_MACHINE", "TENSEI_CLAUDE_HOME"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const H = process.env.TENSEI_HOME;
  const rejects = async (p, code) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${code} 가 나야 하는데 통과함`);
    assert.equal(err.code, code, err.message);
    assert.ok(err.message);
    return err;
  };
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const S = path.join(T, "store");
    const proj = (id, text) => {
      const f = path.join(T, ".claude", "projects", "C--work", `${id}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      return f;
    };
    const settingsFile = (m) => path.join(S, "machines", m, "settings.json.enc");

    // 저장소에서 읽은 설정의 형식: 간격·시각이 맞아야 하고 나머지는 버린다
    assert.equal(cleanSettings(null), null);
    assert.equal(cleanSettings({ interval: 7, updatedAt: "2026-12-11T00:00:00.000Z" }), null);
    assert.equal(cleanSettings({ interval: 60, updatedAt: "어제" }), null);
    assert.equal(cleanSettings({ interval: "60", updatedAt: "2026-12-11T00:00:00.000Z" }), null);
    assert.deepEqual(cleanSettings({ interval: 0, updatedAt: "2026-12-11T00:00:00.000Z", applied: "x", evil: 1 }), { v: 1, interval: 0, updatedAt: "2026-12-11T00:00:00.000Z", applied: null });

    await setup({ machine: "pcU", backend: "folder", store: S });
    const cfgU = loadConfig();
    assert.equal(cfgU.intervalAt, null, "간격을 정한 적이 없는데 시각이 있음");
    const cfgO = { ...cfgU, machine: "pcO", interval: 60, intervalAt: null };
    // 두 PC 모두 저장소에 세션 하나씩
    assert.equal((await backup(cfgU, { sessionId: "u1", transcriptPath: proj("u1", "pcU 세션") })).status, "uploaded");
    assert.equal((await backup(cfgO, { sessionId: "o1", transcriptPath: proj("o1", "pcO 세션") })).status, "uploaded");

    // 아무도 적지 않았으면 다른 PC는 모름(null), 이 PC는 이 PC의 설정. 맞출 때도 쓰지 않는다 (정한 적 없는 기본값은 적지 않음)
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), { machine: "pcO", interval: null, pending: false, updatedAt: null });
    assert.deepEqual(await getMachineSettings(cfgU, "pcU"), { machine: "pcU", interval: 60, pending: false, updatedAt: null });
    assert.deepEqual((await listMachines(cfgU)).map((m) => [m.machine, m.interval]).sort(), [["pcO", null], ["pcU", 60]]);
    assert.equal((await syncSettings()).action, "none");
    assert.ok(!fs.existsSync(settingsFile("pcU")), "정한 적 없는 기본값을 저장소에 적음");

    // 실패: 이름·간격·없는 PC. 아무것도 쓰지 않는다
    await rejects(getMachineSettings(cfgU, "../x"), "MACHINE_NAME_INVALID");
    const nf = await rejects(getMachineSettings(cfgU, "pcZ"), "MACHINE_NOT_FOUND");
    assert.deepEqual([...nf.params.machines].sort(), ["pcO", "pcU"]);
    for (const bad of [7, 2000, "x", 1.5, null]) await rejects(setMachineSettings(cfgU, { machine: "pcO", interval: bad }), "INTERVAL_INVALID");
    await rejects(setMachineSettings(cfgU, { machine: "pcZ", interval: 60 }), "MACHINE_NOT_FOUND");
    await rejects(setMachineSettings(cfgU, { machine: "__proto__", interval: 60 }), "MACHINE_NAME_INVALID");
    assert.ok(!fs.existsSync(path.join(S, "machines", "pcZ")), "없는 PC의 설정을 만듦");
    assert.ok(!fs.existsSync(settingsFile("pcO")));

    // 다른 PC의 간격 적기: 암호화해서, 그 PC가 받아 쓰기 전까지 pending. 같은 값이면 다시 쓰지 않는다
    const setO = await setMachineSettings(cfgU, { machine: "pcO", interval: "120" });
    assert.deepEqual([setO.machine, setO.interval, setO.pending, typeof setO.updatedAt], ["pcO", 120, true, "string"]);
    const encO = fs.readFileSync(settingsFile("pcO"));
    assert.equal(encO.subarray(0, 4).toString(), "TNS1", "설정이 암호화되지 않음");
    assert.ok(!fs.existsSync(path.join(S, "machines", "pcO", "settings.json")), "평문 설정이 있음");
    assert.deepEqual(await setMachineSettings(cfgU, { machine: "pcO", interval: 120 }), setO);
    assert.ok(fs.readFileSync(settingsFile("pcO")).equals(encO), "같은 값인데 다시 씀");
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), setO);
    assert.equal((await listMachines(cfgU)).find((m) => m.machine === "pcO").interval, 120);

    // 다른 PC(pcO)가 이 PC(pcU)의 간격을 적어 두면, 이 PC는 다음에 맞출 때 받아 쓰고 받아 썼다고 적는다
    const forU = await setMachineSettings(cfgO, { machine: "pcU", interval: 240 });
    assert.equal(forU.pending, true);
    assert.equal(loadConfig().interval, 60, "맞추기 전에 바뀜");
    const applied = await syncSettings();
    assert.deepEqual([applied.action, applied.interval, applied.previous], ["applied", 240, 60]);
    assert.equal(loadConfig().interval, 240);
    assert.equal(loadConfig().intervalAt, forU.updatedAt, "받아 쓴 설정의 시각을 적지 않음");
    assert.deepEqual(await getMachineSettings(cfgO, "pcU"), { ...forU, pending: false });
    assert.deepEqual(await getMachineSettings(loadConfig(), "pcU"), { machine: "pcU", interval: 240, pending: false, updatedAt: forU.updatedAt });
    assert.equal((await syncSettings()).action, "none", "이미 받아 쓴 설정을 또 받아 씀");

    // 이 PC에서 직접 바꾸면 저장소에도 적는다 (다른 PC에서 보면 pending 아님)
    assert.equal((await setIntervalMinutes(30)).interval, 30);
    const mine = await getMachineSettings(cfgO, "pcU");
    assert.deepEqual([mine.interval, mine.pending, mine.updatedAt], [30, false, loadConfig().intervalAt]);
    assert.ok(mine.updatedAt > forU.updatedAt, "직접 바꾼 시각이 받아 쓴 설정보다 앞섬");

    // 엇갈림 1: 다른 PC가 적은 값을 아직 받아 쓰기 전에 이 PC에서 직접 바꾸면, 방금 바꾼 이 PC의 값을 따른다
    await setMachineSettings(cfgO, { machine: "pcU", interval: 360 });
    await setIntervalMinutes("45");
    assert.equal(loadConfig().interval, 45);
    const after1 = await getMachineSettings(cfgO, "pcU");
    assert.deepEqual([after1.interval, after1.pending], [45, false]);
    assert.equal((await syncSettings()).action, "none");
    assert.equal(loadConfig().interval, 45, "직접 바꾼 값을 그 전의 요청이 덮어씀");

    // 엇갈림 2: 이 PC에서 바꾼 것을 저장소에 적지 못했다 (saveInterval 만). 다음에 맞출 때 이 PC 쪽이 더 새로우니 그때 적는다
    saveInterval(90);
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 45);
    assert.equal((await syncSettings()).action, "recorded");
    assert.deepEqual([(await getMachineSettings(cfgO, "pcU")).interval, loadConfig().interval], [90, 90]);
    // 엇갈림 3: 그 뒤에 다른 PC가 바꾼 것은 더 새로우니 이 PC가 받아 쓴다 (0 = 끄기도)
    await setMachineSettings(cfgO, { machine: "pcU", interval: 0 });
    assert.equal((await syncSettings()).action, "applied");
    assert.equal(loadConfig().interval, 0, "간격 0(끄기)을 받아 쓰지 않음");
    ok("PC마다의 백업 설정: 다른 PC의 간격은 암호화해 저장소에 (pending), 받아 쓰면 pending 아님, 이 PC에서 바꾸면 저장소에도, 더 새로운 쪽을 따름");

    // 깨진 설정 파일 (암호화되지 않은 가짜, 먼 미래 시각): 받아 쓰지 않는다. 이 PC의 설정을 다시 적는다
    fs.writeFileSync(settingsFile("pcU"), Buffer.from(JSON.stringify({ v: 1, interval: 1440, updatedAt: "2099-01-01T00:00:00.000Z", applied: null })));
    assert.equal((await syncSettings()).action, "recorded");
    assert.equal(loadConfig().interval, 0, "깨진 파일의 값을 받아 씀");
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 0);
    // 다른 PC의 깨진 설정: 목록·보기에는 모름(null), 다시 적을 수 있다
    fs.writeFileSync(settingsFile("pcO"), Buffer.from("TNS1 깨진 파일"));
    assert.equal((await listMachines(cfgU)).find((m) => m.machine === "pcO").interval, null);
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), { machine: "pcO", interval: null, pending: false, updatedAt: null });
    assert.equal((await setMachineSettings(cfgU, { machine: "pcO", interval: 15 })).interval, 15);
    // 이 PC의 설정 자리가 파일이 아니라 폴더라 쓰기가 실패해도: 맞추기는 던지지 않고(기록만) 올리기는 그대로 된다
    fs.rmSync(settingsFile("pcU"), { force: true });
    fs.mkdirSync(settingsFile("pcU"));
    proj("u1", "다음 턴");
    const logFile = path.join(H, "logs", "upload.log");
    const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").length : 0;
    assert.equal(await syncSettings(), null);
    const upRes = await uploadNow(loadConfig(), { sessionId: "u1" });
    assert.equal(upRes.results.find((x) => x.sessionId === "u1").result.status, "uploaded", "설정을 못 써서 올리기가 멈춤");
    assert.match(fs.readFileSync(logFile, "utf8").slice(logBefore), /이 PC의 백업 설정을 확인하지 못함 \(올리기는 그대로 함\)/);
    fs.rmSync(settingsFile("pcU"), { recursive: true, force: true });
    // 저장소가 이상한 동안(키 표식을 못 읽음): 맞추기는 던지지 않고, 직접 바꾼 간격은 이 PC에 그대로 남는다
    const marker = path.join(S, "tensei-key.json");
    const markerBuf = fs.readFileSync(marker);
    fs.writeFileSync(marker, "{ 깨진 표식");
    try {
      assert.equal(await syncSettings(), null);
      assert.equal((await setIntervalMinutes(60)).interval, 60);
      assert.equal(loadConfig().interval, 60);
    } finally {
      fs.writeFileSync(marker, markerBuf);
    }
    // 저장소가 돌아오면 이 PC 쪽이 더 새로워 그때 적힌다
    assert.equal((await syncSettings()).action, "recorded");
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 60);
    ok("설정 파일이 없거나 깨졌거나 저장소를 읽지 못해도: 던지지 않고 기록만, 올리기는 그대로, 목록에는 모름(null), 나중에 이 PC 값을 적음");

    // 키를 바꿔도(rekey) 설정은 새 키·새 위치로 함께 옮긴다
    await rekey(loadConfig());
    const rk = loadConfig();
    assert.equal((await getMachineSettings(rk, "pcO")).interval, 15);
    assert.equal((await getMachineSettings({ ...rk, machine: "pcO" }, "pcU")).interval, 60);
    assert.ok(!fs.existsSync(settingsFile("pcO")), "예전 위치에 설정이 남음");
    ok("키 교체: PC마다의 설정도 새 키로 옮김");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "queue", "uploads", "schedule.json"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
}

// ---------- PC 이름 바꾸기 (POST /api/rename-machine) ----------
// 임시 HOME 과 임시 폴더 저장소에서만. 이 PC는 pcU (HOME 의 설정), 다른 PC들은 설정 객체만 바꿔 흉내 낸다.
{
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-rename-"));
  const envKeys = ["TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO", "TENSEI_MACHINE", "TENSEI_CLAUDE_HOME"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const H = process.env.TENSEI_HOME;
  const rejects = async (p, code) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, code + " 가 나야 하는데 통과함");
    assert.equal(err.code, code, err.message);
    assert.ok(err.message);
    return err;
  };
  const crypto = await import("node:crypto");
  const open = (key, buf) => {
    assert.equal(buf.subarray(0, 4).toString(), "TNS1", "암호화되지 않음");
    const d = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(key, buf.subarray(4, 20), 32), buf.subarray(20, 32));
    d.setAuthTag(buf.subarray(32, 48));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(48)), d.final()]).toString("utf8"));
  };
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const S = path.join(T, "store");
    const proj = (id, text) => {
      const f = path.join(T, ".claude", "projects", "C--work", id + ".jsonl");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      return f;
    };
    // 저장소 안의 파일 (경로 → 내용)
    /** @type {(dir?: string) => Map<string, any>} */
    const files = (dir = S) => new Map(fs.readdirSync(dir, { recursive: true }).map((f) => f.replaceAll("\\", "/")).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(dir, f))]));
    const snap = (dir) => JSON.stringify([...files(dir)].map(([k, v]) => [k, crypto.createHash("sha256").update(v).digest("hex")]).sort());
    const under = (p, dir) => [...files(dir).keys()].filter((k) => k.startsWith(p));

    // 이름 기록의 형식: 이름 규칙에 맞는 것만, 자기 자신을 가리키는 것은 버린다
    const cr = cleanRenames({ machines: { a: { to: "b", at: "t" }, "../x": { to: "b", at: "t" }, c: { to: "../y", at: "t" }, d: { to: "d", at: "t" }, e: { to: "f" }, __proto__: { to: "z", at: "t" } } });
    assert.deepEqual(Object.keys(cr.machines), ["a"]);
    assert.equal(Object.getPrototypeOf(cr.machines), null);

    await setup({ machine: "pcU", backend: "folder", store: S });
    const key = loadConfig().key;
    const cfgU = loadConfig();
    const cfgOf = (m) => ({ ...loadConfig(), machine: m });
    // pcU: u1. pcO: o1 (pcU 가 이어받음), o2 (지움), o3 (바통은 pcO), 백업 설정
    const u1 = proj("u1", "pcU 의 세션");
    assert.equal((await backup(cfgU, { sessionId: "u1", transcriptPath: u1 })).status, "uploaded");
    const o1 = proj("o1", "pcO 의 세션 하나 " + "x".repeat(300 * 1024));
    for (const [id, f] of [["o1", o1], ["o2", proj("o2", "지울 세션")], ["o3", proj("o3", "pcO 의 세션 셋")]]) assert.equal((await backup(cfgOf("pcO"), { sessionId: id, transcriptPath: f })).status, "uploaded");
    await deleteSession(cfgU, { machine: "pcO", sessionId: "o2" });
    await setMachineSettings(cfgU, { machine: "pcO", interval: 120 });
    const restored = await restore(cfgOf("pcU"), { machine: "pcO", sessionId: "o1", targetCwd: path.join(T, "work") });
    assert.equal(restored.baton.holder, "pcU");
    const beforeFiles = files();
    const pcOFiles = [...beforeFiles.keys()].filter((k) => k.startsWith("machines/pcO/"));
    assert.ok(pcOFiles.some((k) => k.endsWith(".br.enc")) && pcOFiles.includes("machines/pcO/settings.json.enc"));

    // 실패: 이름 규칙, 없는 PC, 이미 있는 이름(대소문자만 달라도). 저장소는 그대로
    const s0 = snap();
    for (const to of ["../x", "", "  ", "a/b", "a b", "__proto__", 5, null, undefined]) await rejects(renameMachine(cfgU, { machine: "pcO", to }), "MACHINE_NAME_INVALID");
    await rejects(renameMachine(cfgU, { machine: "../pcO", to: "pcN" }), "MACHINE_NAME_INVALID");
    await rejects(renameMachine(cfgU, { to: "pcN" }), "MACHINE_NAME_INVALID");
    const nf = await rejects(renameMachine(cfgU, { machine: "pcZ", to: "pcN" }), "MACHINE_NOT_FOUND");
    assert.deepEqual([...nf.params.machines].sort(), ["pcO", "pcU"]);
    for (const to of ["pcU", "PCU", "PCO", "pcu"]) {
      const e = await rejects(renameMachine(cfgU, { machine: "pcO", to }), "MACHINE_EXISTS");
      assert.deepEqual(e.params, { machine: to, reason: "exists" });
    }
    await rejects(renameMachine({ ...cfgU, backend: null }, { machine: "pcO", to: "pcN" }), "NOT_CONFIGURED");
    assert.deepEqual(await renameMachine(cfgU, { machine: "pcO", to: "pcO" }), { machine: "pcO", thisMachine: false });
    assert.equal(snap(), s0, "거절한 요청(또는 같은 이름)이 저장소를 바꿈");
    // 인덱스를 이 키로 풀 수 없는 PC (다른 키로 올린 기록): 고치지 못한 인덱스를 옮기지 않고 아무것도 바꾸지 않는다
    fs.mkdirSync(path.join(S, "machines", "pcG"), { recursive: true });
    fs.writeFileSync(path.join(S, "machines", "pcG", "index.json.enc"), Buffer.concat([Buffer.from("TNS1"), crypto.randomBytes(80)]));
    const s1 = snap();
    await rejects(renameMachine(cfgU, { machine: "pcG", to: "pcH" }), "DECRYPT_FAILED");
    assert.equal(snap(), s1, "풀 수 없는 인덱스의 PC를 옮김");
    fs.rmSync(path.join(S, "machines", "pcG"), { recursive: true, force: true });
    ok("PC 이름 바꾸기 실패: 이름 규칙·없는 PC·이미 있는 이름(대소문자만 달라도) → 저장소 그대로");

    // 다른 PC(pcO → pcN): 모든 파일을 내용 그대로 옮기고, 인덱스는 새 이름으로 다시 암호화, 바통·삭제 기록·이름 기록을 고친다
    assert.deepEqual(await renameMachine(cfgU, { machine: "pcO", to: " pcN " }), { machine: "pcN", thisMachine: false });
    const after = files();
    assert.deepEqual(under("machines/pcO/"), [], "예전 이름 아래에 남음");
    for (const k of pcOFiles) {
      const nk = k.replace("machines/pcO/", "machines/pcN/");
      assert.ok(after.has(nk), nk + " 가 옮겨지지 않음");
      if (!k.endsWith("index.json.enc")) assert.ok(after.get(nk).equals(beforeFiles.get(k)), nk + " 내용이 바뀜");
    }
    const idxN = open(key, after.get("machines/pcN/index.json.enc"));
    assert.deepEqual(Object.keys(idxN.sessions).sort(), ["o1", "o3"]);
    assert.ok(Object.values(idxN.sessions).every((m) => m.machine === "pcN"), "인덱스의 PC 이름이 그대로");
    assert.equal(open(key, after.get("batons/o3.json.enc")).holder, "pcN");
    assert.deepEqual([open(key, after.get("batons/o1.json.enc")).holder, open(key, after.get("batons/o1.json.enc")).from], ["pcU", "pcN"]);
    assert.ok(after.get("batons/u1.json.enc").equals(beforeFiles.get("batons/u1.json.enc")), "상관없는 바통을 고침");
    const tombAfter = open(key, after.get("deleted.json.enc"));
    assert.ok(tombAfter.sessions.pcN.o2 && !tombAfter.sessions.pcO, "삭제 기록이 새 이름으로 옮겨지지 않음");
    const renAfter = open(key, after.get("renamed.json.enc"));
    assert.deepEqual(Object.keys(renAfter.machines), ["pcO"]);
    assert.equal(renAfter.machines.pcO.to, "pcN");
    assert.ok(!after.has("renamed.json"), "평문 이름 기록이 있음");
    assert.ok(![...after.values()].some((b) => b.includes(Buffer.from("pcN"))), "새 이름이 평문으로 남음");
    assert.equal(loadConfig().machine, "pcU", "다른 PC의 이름을 바꿨는데 이 PC의 이름이 바뀜");
    assert.deepEqual((await listMachines(cfgU)).map((m) => m.machine).sort(), ["pcN", "pcU"]);
    assert.deepEqual((await listSessions(cfgU, "pcN")).map((x) => x.sessionId).sort(), ["o1", "o3"]);
    assert.equal((await getMachineSettings(cfgU, "pcN")).interval, 120, "백업 설정이 옮겨지지 않음");
    const back = await restore(cfgOf("pcU"), { machine: "pcN", sessionId: "o1", targetCwd: path.join(T, "work") });
    // 이어받기는 작업 폴더 경로만 바꾼다. 되돌려 견주면 원래 대화 기록과 같아야 한다 (옮긴 조각이 그대로 풀림)
    const pathInJson = (p) => JSON.stringify(p).slice(1, -1);
    assert.equal(fs.readFileSync(back.transcript, "utf8").split(pathInJson(path.join(T, "work"))).join(pathInJson("C:\\work")), fs.readFileSync(o1, "utf8"), "옮긴 조각으로 이어받은 대화가 다름");
    ok("다른 PC 이름 바꾸기: 조각·설정은 내용 그대로 옮김, 인덱스·바통(holder, from)·삭제 기록을 새 이름으로, 이름 기록은 암호화");

    // 예전 이름의 PC(pcO)가 다음에 올리면: 예전 이름으로 올리지 않고 새 이름을 받아 써서 그 아래로 (바뀐 조각만)
    const oldPc = cfgOf("pcO");
    fs.appendFileSync(path.join(T, ".claude", "projects", "C--work", "o3.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "이름이 바뀐 뒤" } }) + "\n");
    const r3 = await backup(oldPc, { sessionId: "o3", transcriptPath: path.join(T, ".claude", "projects", "C--work", "o3.jsonl") });
    assert.equal(oldPc.machine, "pcN", "올리는 쪽이 새 이름을 받아 쓰지 않음");
    assert.deepEqual([r3.status, r3.written], ["uploaded", 1], "새 이름 아래로 바뀐 조각만 올리지 않음");
    assert.match((await listSessions(cfgU, "pcN")).find((x) => x.sessionId === "o3").title, /pcO 의 세션 셋/);
    assert.deepEqual(under("machines/pcO/"), [], "예전 이름으로 올림");
    assert.equal(loadConfig().machine, "pcU", "다른 PC의 설정 파일을 바꿈 (이 HOME 은 pcU 의 것)");
    // 지운 세션(o2)은 새 이름에서도 지운 채로
    assert.equal((await backup(cfgOf("pcO"), { sessionId: "o2", transcriptPath: proj("o2", "지운 세션의 다음 턴") })).status, "deleted");
    assert.deepEqual(under("machines/pcN/sessions/o2"), [], "지운 세션이 새 이름 아래 되살아남");
    ok("예전 이름의 PC가 올리면 새 이름을 받아 써서 그 아래로 (예전 이름으로는 올리지 않음, 지운 세션도 그대로)");

    // 다른 PC의 예전 이름은 다른 PC에 붙일 수 없다. 같은 PC를 되돌리는 것은 된다 (A→B→A), 잇달아 바꾸면 모두 마지막 이름으로
    const rs = await rejects(renameMachine(cfgU, { machine: "pcU", to: "pcO" }), "MACHINE_EXISTS");
    assert.equal(rs.params.reason, "renamed");
    await rejects(renameMachine(cfgU, { machine: "pcU", to: "PCO" }), "MACHINE_EXISTS");
    await renameMachine(cfgU, { machine: "pcN", to: "pcO" });
    assert.deepEqual(Object.fromEntries(Object.entries(open(key, files().get("renamed.json.enc")).machines).map(([k, v]) => [k, v.to])), { pcN: "pcO" });
    await renameMachine(cfgU, { machine: "pcO", to: "pcN" });
    await renameMachine(cfgU, { machine: "pcN", to: "pcM" });
    assert.deepEqual(Object.fromEntries(Object.entries(open(key, files().get("renamed.json.enc")).machines).map(([k, v]) => [k, v.to])), { pcO: "pcM", pcN: "pcM" });
    const stale = cfgOf("pcO");
    assert.deepEqual(await followRename(stale), { from: "pcO", to: "pcM" });
    assert.equal(stale.machine, "pcM");
    assert.deepEqual((await listMachines(cfgU)).map((m) => m.machine).sort(), ["pcM", "pcU"]);
    ok("예전 이름은 다른 PC에 못 붙임 (reason renamed), 되돌리기는 됨, 잇달아 바꾸면 예전 이름 모두 마지막 이름으로");

    // 지운 PC의 이름도 붙일 수 없다 (그 PC가 몰래 되살아나 섞이지 않게)
    assert.equal((await backup(cfgOf("pcD"), { sessionId: "d1", transcriptPath: proj("d1", "지울 PC") })).status, "uploaded");
    await deleteMachine(cfgU, { machine: "pcD" });
    assert.equal((await rejects(renameMachine(cfgU, { machine: "pcM", to: "pcD" }), "MACHINE_EXISTS")).params.reason, "deleted");
    await rejects(renameMachine(cfgU, { machine: "pcD", to: "pcQ" }), "MACHINE_NOT_FOUND");
    ok("지운 PC의 이름은 MACHINE_EXISTS (reason deleted), 지운 PC는 MACHINE_NOT_FOUND");

    // 올리는 사이 다른 PC(대시보드)가 이 PC의 이름을 바꾸면 (폴더는 조각이 바로 닿는다): 다음 조각을 쓰기 전에 알아보고
    // 새 이름을 받아 써서 새 이름 아래로 끝까지 올린다. 예전 이름 아래 남는 것이 없다. 인덱스가 아직 없던 첫 업로드도 같다.
    // 이름 바꾸기는 다른 프로세스로, 조각 하나가 올라간 순간에 (그동안 이 프로세스는 멈춰 있다) 한다.
    const renameElsewhere = (machine, to) =>
      execFileSync(process.execPath, ["--input-type=module", "-e", "import { renameMachine, loadConfig } from " + JSON.stringify(new URL("../lib/core.mjs", import.meta.url).href) + "; await renameMachine(loadConfig(), { machine: " + JSON.stringify(machine) + ", to: " + JSON.stringify(to) + " });"], { env: process.env, stdio: "pipe" });
    const bigLine = (n) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: crypto.randomBytes(n).toString("base64") }] } }) + "\n";
    for (const [m, to, first] of /** @type {[string, string, boolean][]} */ ([["pcK", "pcL", false], ["pcW", "pcX", true]])) {
      const id = m.toLowerCase() + "1";
      const tr = proj(id, m + " 의 세션");
      const pc = cfgOf(m);
      if (!first) assert.equal((await backup(pc, { sessionId: id, transcriptPath: tr })).status, "uploaded");
      fs.appendFileSync(tr, bigLine(700 * 1024));
      let fired = 0;
      const r = await backup(pc, { sessionId: id, transcriptPath: tr }, { onProgress: (p) => { if (p.done === 1 && !fired++) renameElsewhere(m, to); } });
      assert.ok(fired >= 1, "올리는 중에 이름을 바꾸지 못함");
      assert.equal(r.status, "uploaded", JSON.stringify(r));
      assert.equal(pc.machine, to, "올리던 쪽이 새 이름을 받아 쓰지 않음");
      assert.deepEqual(under("machines/" + m + "/"), [], "예전 이름 아래에 올리던 조각이 남음 (" + m + ")");
      const idx = open(key, files().get("machines/" + to + "/index.json.enc"));
      assert.deepEqual([idx.sessions[id].bytes, idx.sessions[id].machine], [fs.statSync(tr).size, to]);
      // 다른 폴더로 이어받아 (원래 대화 기록 파일을 덮지 않게) 경로만 되돌려 견준다
      const got = await restore(cfgOf("pcU"), { machine: to, sessionId: id, targetCwd: path.join(T, "race") });
      assert.notEqual(path.resolve(got.transcript), path.resolve(tr));
      assert.equal(fs.readFileSync(got.transcript, "utf8").split(pathInJson(path.join(T, "race"))).join(pathInJson("C:\\work")), fs.readFileSync(tr, "utf8"), "새 이름 아래 세션을 이어받은 내용이 다름 (" + m + ")");
    }
    ok("올리는 중에 다른 PC가 이름을 바꾸면: 다음 조각 전에 알아보고 새 이름 아래로 끝까지 (예전 이름 아래 남는 것 없음, 첫 업로드도)");

    // 이 PC(pcU → pcV): 저장소와 함께 이 PC의 설정·올린 기록도 바로 새 이름으로. 다음 백업은 바뀐 조각만
    process.env.TENSEI_MACHINE = "pcU";
    await rejects(renameMachine(loadConfig(), { machine: "pcU", to: "pcV" }), "MACHINE_ENV");
    delete process.env.TENSEI_MACHINE;
    const stU = Object.keys(loadState()).filter((k) => k.includes(":pcU:"));
    assert.ok(stU.length >= 2);
    assert.deepEqual(await renameMachine(loadConfig(), { machine: "pcU", to: "pcV" }), { machine: "pcV", thisMachine: true });
    assert.equal(loadConfig().machine, "pcV", "이 PC의 설정이 바뀌지 않음");
    assert.ok(!Object.keys(loadState()).some((k) => k.includes(":pcU:")), "올린 기록이 예전 이름으로 남음");
    assert.equal(Object.keys(loadState()).filter((k) => k.includes(":pcV:")).length, stU.length);
    assert.equal((await backup(loadConfig(), { sessionId: "u1", transcriptPath: u1 })).status, "unchanged", "올린 기록이 옮겨지지 않음");
    proj("u1", "이름을 바꾼 뒤의 턴");
    const ru = await backup(loadConfig(), { sessionId: "u1", transcriptPath: u1 });
    assert.deepEqual([ru.status, ru.written], ["uploaded", 1]);
    assert.deepEqual(under("machines/pcU/"), []);
    assert.equal(open(key, files().get("batons/o1.json.enc")).holder, "pcV", "이 PC가 가진 바통이 새 이름으로 바뀌지 않음");
    assert.equal((await getBaton(loadConfig(), "u1")).holder, "pcV");
    assert.equal((await listMachines(loadConfig())).find((m) => m.isThisMachine).machine, "pcV");
    ok("이 PC 이름 바꾸기: 설정·올린 기록을 바로 새 이름으로 (다음 백업은 바뀐 조각만), 이 PC의 바통도, TENSEI_MACHINE 이면 MACHINE_ENV");

    // 키를 바꿔도(rekey) 이름 기록은 새 위치로 옮긴다. 아직 받아 쓰지 않은 PC도 새 이름으로 간다
    await rekey(loadConfig());
    const root2 = JSON.parse(fs.readFileSync(path.join(S, "tensei-key.json"), "utf8")).root;
    assert.ok(files().has(root2 + "/renamed.json.enc") && !files().has("renamed.json.enc"), "이름 기록이 새 위치로 옮겨지지 않음");
    const late = cfgOf("pcN");
    assert.equal((await backup(late, { sessionId: "o3", transcriptPath: path.join(T, ".claude", "projects", "C--work", "o3.jsonl"), revive: true })).status, "uploaded");
    assert.equal(late.machine, "pcM");
    assert.deepEqual(under(root2 + "/machines/pcN/"), []);
    ok("키 교체: 이름 기록도 새 키·새 위치로, 아직 받아 쓰지 않은 PC도 새 이름으로");

    // 암호화 없이 쓰는 폴더: 이름 기록도 평문, 나머지는 같다
    const P = path.join(T, "plain");
    fs.rmSync(path.join(H, "key"), { force: true }); // 이 PC의 키를 쓰지 않게 (setup 은 있는 키를 그대로 쓴다)
    await setup({ machine: "pcP", backend: "folder", store: P, encrypt: false });
    const pp = proj("p1", "평문 세션");
    assert.equal((await backup(loadConfig(), { sessionId: "p1", transcriptPath: pp })).status, "uploaded");
    assert.equal((await backup(cfgOf("pcQ"), { sessionId: "q1", transcriptPath: proj("q1", "평문 다른 PC") })).status, "uploaded");
    const chunkQ = files(P).get("machines/pcQ/sessions/q1/0000.br");
    assert.deepEqual(await renameMachine(loadConfig(), { machine: "pcQ", to: "pcR" }), { machine: "pcR", thisMachine: false });
    assert.ok(files(P).get("machines/pcR/sessions/q1/0000.br").equals(chunkQ));
    assert.equal(JSON.parse(files(P).get("machines/pcR/index.json")).sessions.q1.machine, "pcR");
    assert.equal(JSON.parse(files(P).get("batons/q1.json")).holder, "pcR");
    assert.equal(JSON.parse(files(P).get("renamed.json")).machines.pcQ.to, "pcR");
    assert.deepEqual(under("machines/pcQ", P), []);
    await renameMachine(loadConfig(), { machine: "pcP", to: "pcS" });
    assert.equal(loadConfig().machine, "pcS");
    assert.equal(loadConfig().key, null);
    ok("암호화 없이 쓰는 폴더도: 다른 PC·이 PC 이름 바꾸기");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "queue", "uploads", "schedule.json", "locks"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
}

// ---------- 연결 과정의 예외 처리: 토큰 찾기·GitLab·동기화 폴더 ----------
// 가짜 GitLab(test/mock-forge.mjs), 임시 HOME, 임시 폴더에서만. gh/glab 은 실제로 실행하지 않는다 (tokenCli.run 을 바꿔 흉내).
{
  const S = await import("../lib/stores.mjs");
  const { absoluteStore } = await import("../lib/ui-server.mjs");
  const { folderPath } = await import("../lib/core.mjs");
  const forge = await startMockForge();
  const H = process.env.TENSEI_HOME;
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-connect-"));
  const envKeys = ["TENSEI_GITHUB_API", "TENSEI_GITLAB_API", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST", "TENSEI_KEY"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const realRun = S.tokenCli.run, realRename = S.folderOps.rename;
  const net = await import("node:net");
  const require_net = () => net;
  const codeOf = (fn) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    assert.fail("오류가 나야 하는데 통과함");
  };
  const codeOfAsync = async (p) => {
    try {
      await (typeof p === "function" ? p() : p);
    } catch (e) {
      return e;
    }
    assert.fail("오류가 나야 하는데 통과함");
  };
  const cleanHome = () => {
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "tokens.json"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
  };
  try {
    for (const k of envKeys) delete process.env[k];

    // 1. gh/glab 이 '설치 안 됨'(ENOENT)과 '로그인 안 됨'(실패·빈 출력)을 다른 코드·문구로
    const calls = [];
    S.tokenCli.run = (cli, args, opts) => {
      calls.push([cli, args, opts.cwd]);
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    };
    let e = await codeOfAsync(() => S.findToken("github"));
    assert.equal(e.code, "TOKEN_MISSING");
    assert.deepEqual(e.params, { backend: "github", cli: "missing" });
    assert.match(e.message, /gh 를 찾지 못했습니다/);
    assert.match(e.message, /TENSEI_GITHUB_TOKEN/);
    assert.match(e.message, /gh auth login/);
    assert.equal(calls[0][2], os.homedir(), "현재 폴더에서 gh 를 실행함");
    e = await codeOfAsync(() => S.findToken("gitlab"));
    assert.equal(e.code, "TOKEN_MISSING");
    assert.deepEqual(calls.at(-1)[1], ["auth", "token", "--hostname", "gitlab.com"], "glab 에 gitlab.com 을 정해 주지 않음");
    S.tokenCli.run = () => {
      throw Object.assign(new Error("Command failed"), { status: 1 });
    };
    e = await codeOfAsync(() => S.findToken("gitlab"));
    assert.equal(e.code, "TOKEN_CLI_NOT_LOGGED_IN");
    assert.equal(e.params.cli, "notLoggedIn");
    assert.match(e.message, /glab auth login --hostname gitlab\.com/);
    S.tokenCli.run = () => "  \n";
    assert.equal((await codeOfAsync(() => S.findToken("github"))).code, "TOKEN_CLI_NOT_LOGGED_IN", "빈 출력을 로그인으로 봄");
    setLang("en");
    assert.match((await codeOfAsync(() => S.findToken("github"))).message, /gh is installed but not logged in/);
    setLang("ko");
    assert.ok(S.TOKEN_MISSING_CODES.has("TOKEN_MISSING") && S.TOKEN_MISSING_CODES.has("TOKEN_CLI_NOT_LOGGED_IN") && S.TOKEN_MISSING_CODES.has("GITLAB_TOKEN_MISSING"));
    // 다른 서버면 glab 을 부르지 않는다. GITLAB_HOST 가 다른 서버면 GITLAB_TOKEN 을 gitlab.com 에 쓰지 않는다.
    calls.length = 0;
    S.tokenCli.run = (cli, args) => {
      calls.push(cli);
      return "cli-token-value";
    };
    assert.equal((await codeOfAsync(() => S.findToken("gitlab", "git.corp.example"))).code, "GITLAB_TOKEN_MISSING");
    assert.equal(calls.length, 0, "회사 서버에 glab(gitlab.com) 토큰을 씀");
    Object.assign(process.env, { GITLAB_TOKEN: "gl-corp-token", GITLAB_HOST: "https://git.corp.example/" });
    assert.equal(S.findToken("gitlab").source, "glab auth token --hostname gitlab.com", "다른 서버의 GITLAB_TOKEN 을 gitlab.com 에 씀");
    assert.equal(S.findToken("gitlab", "git.corp.example").source, "GITLAB_TOKEN");
    delete process.env.GITLAB_HOST;
    assert.equal(S.findToken("gitlab").source, "GITLAB_TOKEN");
    delete process.env.GITLAB_TOKEN;
    S.tokenCli.run = realRun;

    // 2. GITLAB_HOST 가 회사 서버인데 --host 없이 GitLab 을 고르면: gitlab.com 으로 보내지 않고 --host 를 알린다
    process.env.GITLAB_HOST = "gitlab.company.com";
    const before = forge.stats.requests;
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "me/x" }));
    assert.equal(e.code, "GITLAB_HOST_AMBIGUOUS");
    assert.match(e.message, /--host gitlab\.company\.com/);
    assert.equal(forge.stats.requests, before);
    delete process.env.GITLAB_HOST;

    // 3. 네트워크 오류 안내: 인증서(사내 CA) → NODE_EXTRA_CA_CERTS, 주소·연결 거부·시간 초과 → --host 와 VPN
    const tls = S.networkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }), "https://git.corp.example/api/v4/user", "op.gitlabUser");
    assert.equal(tls.code, "NETWORK_ERROR");
    assert.match(tls.message, /NODE_EXTRA_CA_CERTS/);
    assert.match(tls.message, /git\.corp\.example/);
    const nf = S.networkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }), "https://gitlb.com/api/v4/user", "op.gitlabUser");
    assert.match(nf.message, /--host/);
    assert.match(nf.message, /VPN/);
    const to = S.networkError(Object.assign(new Error("aborted"), { name: "TimeoutError" }), "https://x.example/", "op.gitlabUser");
    assert.equal(to.params.detail, "timeout");
    const closed = await new Promise((res) => {
      const srv = require_net().createServer().listen(0, "127.0.0.1", () => {
        const { port } = /** @type {import("node:net").AddressInfo} */ (srv.address());
        srv.close(() => res(port));
      });
    });
    process.env.TENSEI_GITLAB_API = `http://127.0.0.1:${closed}/api/v4`;
    process.env.TENSEI_GITLAB_TOKEN = "gl-token";
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab" }));
    assert.equal(e.code, "NETWORK_ERROR");
    assert.match(e.message, /VPN/, "resolveRepo 의 연결 거부에 안내가 없음");

    // 4. 401/403: 어느 토큰(이름만)을 어느 서버에 보냈는지, 응답 본문은 붙이지 않음. 보호된 브랜치는 따로.
    const a401 = await codeOfAsync(S.fail(new Response('{"message":"401 Unauthorized"}', { status: 401 }), "op.gitlabProject", { source: "TENSEI_GITLAB_TOKEN", host: "gitlab.com" }));
    assert.equal(a401.code, "AUTH_FAILED");
    assert.deepEqual(a401.params, { status: 401, source: "TENSEI_GITLAB_TOKEN", host: "gitlab.com" });
    assert.ok(!a401.message.includes("Unauthorized"), "날 응답 본문이 붙음");
    assert.match(a401.message, /TENSEI_GITLAB_TOKEN/);
    const prot = await codeOfAsync(S.fail(new Response('{"message":"You are not allowed to push into this branch"}', { status: 403 }), "op.gitlabBatch"));
    assert.equal(prot.code, "BRANCH_PROTECTED");
    assert.match(prot.message, /Maintainer/);

    // 5. GitLab 프로젝트 만들기: 그룹이면 그 그룹(namespace_id)에, 없는 그룹이면 개인 네임스페이스에 만들지 않고 멈춤
    process.env.TENSEI_GITLAB_API = `${forge.base}/gl/api/v4`;
    forge.groups.add("mygroup");
    cleanHome();
    const r = await setup({ machine: "pcA", backend: "gitlab", repo: "mygroup/tensei-sessions" });
    assert.equal(r.created, true);
    assert.ok(forge.repos.has("mygroup/tensei-sessions"), "그룹 아래에 만들지 않음");
    assert.ok(!forge.repos.has("me/tensei-sessions"), "개인 네임스페이스에 만듦");
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "nogroup/tensei-sessions" }));
    assert.equal(e.code, "GITLAB_GROUP_CREATE");
    assert.ok(![...forge.repos.keys()].some((k) => k.endsWith("/tensei-sessions") && !k.startsWith("mygroup/")), "엉뚱한 곳에 프로젝트가 남음");
    // 틀린 토큰: 어느 토큰 이름인지 알리고 본문은 없음 (토큰 값은 어디에도 없음)
    process.env.TENSEI_GITLAB_TOKEN = "gl-wrong-token-1234";
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "mygroup/tensei-sessions" }));
    assert.equal(e.code, "AUTH_FAILED");
    assert.equal(e.params.source, "TENSEI_GITLAB_TOKEN");
    assert.ok(!JSON.stringify([e.message, e.params, e.msg]).includes("gl-wrong-token-1234"), "오류에 토큰 값이 들어감");
    // 읽기 범위(read_api)만 있는 토큰: 표식을 쓰기 전에 TOKEN_NO_WRITE
    process.env.TENSEI_GITLAB_TOKEN = "gl-readscope-token";
    forge.repos.set("other/tensei-sessions", { private: true, files: new Map(), head: null });
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "other/tensei-sessions" }));
    assert.equal(e.code, "TOKEN_NO_WRITE");
    assert.equal(forge.repos.get("other/tensei-sessions").files.size, 0, "쓸 수 없는 토큰으로 표식을 쓰려 함");
    delete process.env.TENSEI_GITLAB_TOKEN;
    delete process.env.TENSEI_GITLAB_API;

    // 6. --host 정규화 (https://, 끝의 /), 잘못된 주소는 GITLAB_HOST_INVALID
    assert.equal(S.normalizeHost("https://GitLab.Company.com/"), "gitlab.company.com");
    assert.equal(S.normalizeHost("gitlab.company.com:8443"), "gitlab.company.com:8443");
    assert.equal(codeOf(() => S.normalizeHost("https://evil.example/@x")).code, "GITLAB_HOST_INVALID");

    // 7. 폴더 경로: 앞의 ~ 는 홈 폴더, 대시보드는 상대 경로를 받지 않음
    assert.equal(folderPath("~/Dropbox/tensei"), path.join(os.homedir(), "Dropbox", "tensei"));
    assert.equal(folderPath("~\\Dropbox\\tensei"), path.resolve(path.join(os.homedir(), "Dropbox\\tensei")));
    assert.equal(folderPath("~"), os.homedir());
    assert.equal(codeOf(() => absoluteStore({ store: "Dropbox/tensei" })).code, "FOLDER_PATH_RELATIVE");
    assert.deepEqual(absoluteStore({ store: "~/x" }), { store: "~/x" });
    assert.deepEqual(absoluteStore({ backend: "github" }), { backend: "github" });

    // 8. 폴더 저장소: 파일을 가리키면 FOLDER_NOT_DIR, 위 폴더가 없으면 만들지 않음, 동기화 프로그램이 잡고 있으면 다시 시도 후 FOLDER_BUSY
    const file = path.join(T, "notes.txt");
    fs.writeFileSync(file, "x");
    assert.equal((await codeOfAsync(folderStore({ store: file }).ensure())).code, "FOLDER_NOT_DIR");
    const deep = path.join(T, "unmounted", "nas", "tensei");
    assert.equal((await codeOfAsync(folderStore({ store: deep }).ensure())).code, "FOLDER_PARENT_MISSING");
    assert.ok(!fs.existsSync(path.join(T, "unmounted")), "끊긴 드라이브 자리에 로컬 폴더를 만듦");
    assert.equal((await codeOfAsync(folderStore({ store: deep }).ensure({ create: false }))).code, "FOLDER_NOT_FOUND");
    const B = path.join(T, "busy");
    const fb = folderStore({ store: B });
    assert.equal(await fb.ensure(), "created");
    assert.deepEqual(fs.readdirSync(B), [], "쓰기 확인 파일이 남음");
    let tries = 0;
    S.folderOps.rename = (a, b) => {
      if (++tries < 3) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realRename(a, b);
    };
    await fb.write("index.json", Buffer.from("{}"));
    assert.equal(tries, 3);
    assert.equal(fs.readFileSync(path.join(B, "index.json"), "utf8"), "{}");
    S.folderOps.rename = () => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    };
    e = await codeOfAsync(fb.write("tensei-key.json", Buffer.from("{}")));
    assert.equal(e.code, "FOLDER_BUSY");
    assert.ok(!fs.readdirSync(B).some((n) => n.includes(".tmp-")), "임시 파일이 남음");
    S.folderOps.rename = realRename;

    // 9. 연결: 동기화가 아직 안 된 빈 폴더면 키·표식을 쓰지 않고 FOLDER_EMPTY_ON_JOIN (키 없는 연결 코드도)
    cleanHome();
    const P = path.join(T, "plain-src");
    await setup({ machine: "pcA", backend: "folder", store: P, encrypt: false });
    const plainCode = (await import("../lib/core.mjs")).linkInfo().code;
    const E = path.join(T, "empty");
    fs.mkdirSync(E);
    cleanHome();
    const emptyLink = plainCode.replace(/[A-Za-z0-9_-]+$/, (s) => s); // 같은 코드
    const parsed = parseConnectCode(emptyLink);
    assert.equal(parsed.key ?? null, null, "키 없는 연결 코드여야 함");
    e = await codeOfAsync(setup({ machine: "pcB", store: E, connect: emptyLink }));
    assert.equal(e.code, "FOLDER_EMPTY_ON_JOIN");
    assert.deepEqual(fs.readdirSync(E), [], "빈 폴더에 무언가 씀");
    // 키 없는 연결 코드로 평문 폴더에 연결: 새 키를 만들지 않음 (pcA 가 평문 기록을 올린 뒤)
    fs.mkdirSync(path.join(P, "machines", "pcA"), { recursive: true });
    fs.writeFileSync(path.join(P, "machines", "pcA", "index.json"), JSON.stringify({ v: 1, machine: "pcA", sessions: {} }));
    cleanHome();
    const j = await setup({ machine: "pcB", store: P, connect: emptyLink });
    assert.equal(j.encrypted, false);
    assert.equal(j.createdKey, false);
    assert.ok(!fs.existsSync(path.join(P, "tensei-key.json")), "평문 폴더에 표식을 씀");

    // 10. 새로 만들기: tensei 와 상관없는 파일이 있는 폴더는 FOLDER_NOT_EMPTY (allowNonEmpty 로 넘길 수 있음, 점 파일은 무시)
    const D = path.join(T, "Dropbox");
    fs.mkdirSync(D);
    fs.writeFileSync(path.join(D, ".dropbox"), "");
    fs.writeFileSync(path.join(D, "desktop.ini"), "");
    cleanHome();
    await setup({ machine: "pcA", backend: "folder", store: D }); // 점 파일·desktop.ini 만 있으면 괜찮음
    const D2 = path.join(T, "Dropbox2");
    fs.mkdirSync(D2);
    fs.writeFileSync(path.join(D2, "report.docx"), "");
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "folder", store: D2 }));
    assert.equal(e.code, "FOLDER_NOT_EMPTY");
    assert.equal(e.params.suggest, path.join(D2, "tensei"));
    assert.deepEqual(fs.readdirSync(D2), ["report.docx"]);
    assert.equal((await setup({ machine: "pcA", backend: "folder", store: D2, allowNonEmpty: true })).createdKey, true);

    // 11. 새 키의 표식을 쓴 뒤 설정 저장이 실패하면 표식을 지운다 (어느 PC에도 없는 키로 막히지 않게)
    const R = path.join(T, "rollback");
    cleanHome();
    fs.mkdirSync(path.join(H, "config.json"), { recursive: true }); // 설정 파일을 쓸 수 없게
    e = await codeOfAsync(setup({ machine: "pcA", backend: "folder", store: R }));
    assert.ok(e);
    assert.ok(!fs.existsSync(path.join(R, "tensei-key.json")), "실패했는데 새 키의 표식이 남음");
    cleanHome();
    assert.equal((await setup({ machine: "pcA", backend: "folder", store: R })).createdKey, true, "다시 init 하면 막힘");
  } finally {
    S.tokenCli.run = realRun;
    S.folderOps.rename = realRename;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    cleanHome();
    setLang("ko");
    fs.rmSync(T, { recursive: true, force: true });
    await forge.close();
  }
}
ok("연결 예외 처리: gh/glab 설치 안 됨·로그인 안 됨 구분, GITLAB_HOST, 인증서·주소 안내, 토큰 출처, 그룹 프로젝트, 쓰기 확인, ~ 경로, 폴더(파일·끊긴 드라이브·잠김·빈 폴더 연결·관계없는 파일·표식 되돌리기)");

// ---------- ~/.tensei 의 로컬 JSON 파일: 사람이 고쳤거나 쓰다 끊긴 파일도 형식을 확인하고 안전한 기본값으로 ----------
{
  const garbage = [null, undefined, 0, 7, "x", "", true, [], [1, 2], () => 1];
  // 잠금 파일 { pid, at }
  for (const g of garbage) assert.equal(cleanLockInfo(g), null);
  assert.deepEqual(cleanLockInfo({ pid: 123, at: 5 }), { pid: 123, at: 5 });
  assert.deepEqual(cleanLockInfo({ pid: "123", at: "어제" }), { pid: null });
  assert.deepEqual(cleanLockInfo({ pid: -1 }), { pid: null });
  assert.deepEqual(cleanLockInfo({ pid: 1.5, at: Infinity }), { pid: null });
  ok("잠금 파일: 객체가 아니면 null(쓰다 만 잠금), pid 는 양의 정수만, at 은 숫자만");

  // config.json
  for (const g of garbage) assert.deepEqual(cleanConfigFile(g), {});
  const goodCfg = { machine: "pcA", backend: "github", repo: "me/sessions", host: "git.example.com", store: "/s", interval: 120, intervalAt: "2026-12-11T00:00:00.000Z", lang: "ko" };
  assert.deepEqual(cleanConfigFile(goodCfg), goodCfg);
  assert.deepEqual(cleanConfigFile({ machine: "../evil", backend: 1, store: ["/x"], repo: "", host: {}, interval: 7, intervalAt: "2026-12-11T00:00:00.000Z", lang: "fr" }), {});
  for (const m of ["a/b", "a\\b", "..", ".", "__proto__", "a b", 3]) assert.equal(cleanConfigFile({ machine: m }).machine, undefined, String(m));
  assert.deepEqual(cleanConfigFile({ interval: 60, intervalAt: "어제" }), { interval: 60 }, "형식이 틀린 시각만 뺀다");
  assert.deepEqual(cleanConfigFile({ lang: "Korean" }), { lang: "ko" });
  ok("config.json: 형식이 틀린 값은 빼고(컴퓨터 이름은 isStoreName 만), 간격·시각·언어는 loadConfig 와 같은 규칙");

  // state.json
  for (const g of garbage) assert.deepEqual(cleanState(g), {});
  const rec = { bytes: 10, mtimeMs: 1.5, hashes: ["a", "b"], packed: 0, root: "k/1", fmt: "brp" };
  const st = cleanState(JSON.parse(JSON.stringify({ "keyok:x": "id:fp", "a:b:pc:s1": rec, "a:b:pc:s2": { deleted: true, at: "2026-12-11T00:00:00.000Z" }, n: 5, arr: [1], nul: null })));
  assert.deepEqual(st, { "keyok:x": "id:fp", "a:b:pc:s1": rec, "a:b:pc:s2": { deleted: true, at: "2026-12-11T00:00:00.000Z" } });
  const polluted = cleanState(JSON.parse('{"__proto__": {"bytes": 1, "mtimeMs": 1}, "k": "v"}'));
  assert.equal(Object.getPrototypeOf(polluted), Object.prototype, "__proto__ 키로 프로토타입이 바뀜");
  assert.deepEqual(Object.keys(polluted), ["k"]);
  for (const g of garbage) assert.equal(cleanUploadState(g), null);
  assert.equal(cleanUploadState({ bytes: "10", mtimeMs: 1 }), null, "크기가 문자열");
  assert.equal(cleanUploadState({ bytes: 10 }), null, "시각 없음");
  assert.equal(cleanUploadState({ bytes: 10, mtimeMs: 1, hashes: "abc" }), null, "해시가 문자열이면 믿지 않는다");
  assert.equal(cleanUploadState({ bytes: 10, mtimeMs: 1, hashes: { 0: "a" } }), null, "해시가 배열이 아니면 믿지 않는다");
  assert.equal(cleanUploadState({ bytes: 10, mtimeMs: 1, hashes: ["a", 2] }), null);
  assert.equal(cleanUploadState({ bytes: 10, mtimeMs: 1, root: 5 }), null, "위치가 문자열이 아니면 믿지 않는다");
  assert.deepEqual(cleanUploadState({ bytes: 10, mtimeMs: 1, packed: -1, fmt: {}, extra: 1 }), { bytes: 10, mtimeMs: 1 });
  assert.deepEqual(cleanUploadState({ deleted: 1, at: 3 }), { deleted: true });
  ok("state.json: 객체가 아니면 빈 상태, 문자열·세션 기록만 남기고, 해시·위치가 틀린 기록은 통째로 버림(처음부터 다시), __proto__ 는 뺀다");

  // uploads/<세션 키 해시>.json (진행 상황)
  for (const g of garbage) assert.equal(cleanProgress(g), null);
  const prog = {
    root: "k/1",
    fmt: "brp",
    kind: "github",
    landed: { p0: { h: "h0", blob: "b0" }, s3: { h: "h3" } },
    running: { done: 1, total: 4, at: 100, pid: 42 },
    last: { id: "1-2", status: "uploaded", at: 1, bytes: 2, mtimeMs: 3, reqAt: 4, label: "github.com/me/s", messages: 9, written: 2, msg: { key: "help.sessionDeleted", params: {} } },
    doneFor: { bytes: 2, mtimeMs: 3, reqAt: 4 },
    reviveOf: "2026-12-11T00:00:00.000Z",
  };
  assert.deepEqual(cleanProgress(JSON.parse(JSON.stringify(prog))), prog);
  assert.deepEqual(cleanProgress({ running: null }), { running: null });
  const badProg = cleanProgress({
    root: 1,
    fmt: [],
    kind: 2,
    landed: { p0: { h: 1 }, "../x": { h: "h" }, s1: "h", p2: { h: "h2", blob: 5 }, __proto__x: { h: "h" } },
    running: { done: "1", total: 4, at: 1, pid: 42 },
    last: { id: 5, status: "uploaded" },
    doneFor: { bytes: "2", mtimeMs: 3, reqAt: 4 },
    reviveOf: 3,
  });
  assert.deepEqual(badProg, { landed: { p2: { h: "h2" } }, running: null });
  assert.equal(cleanProgress({ landed: [] }).landed, undefined);
  assert.deepEqual(cleanProgress({ last: { id: "1", status: "error", message: 3, msg: { key: 1 }, holder: "pcB", messages: "9" } }).last, { id: "1", status: "error", holder: "pcB" });
  ok("진행 상황: 객체가 아니면 null, 조각 번호·해시가 맞는 것만, running·doneFor 는 숫자일 때만, 알릴 결과(last)는 id·status 가 있을 때만");

  // schedule.json
  for (const g of garbage) assert.deepEqual(cleanSchedule(g), {});
  assert.deepEqual(cleanSchedule({ "github:a": { lastAutoAt: 1, lastCommitAt: 2, backoffUntil: 3 }, "folder:b": "x", "gitlab:c": { lastAutoAt: "1", backoffUntil: NaN, other: 1 } }), { "github:a": { lastAutoAt: 1, lastCommitAt: 2, backoffUntil: 3 }, "gitlab:c": {} });
  assert.equal(Object.getPrototypeOf(cleanSchedule(JSON.parse('{"__proto__": {"lastAutoAt": 1}}'))), Object.prototype);
  for (const g of garbage) assert.deepEqual(cleanScheduleEntry(g), {});
  ok("schedule.json: 객체가 아니면 빈 일정, 시각은 숫자만 (없으면 '아직 없음')");

  // queue/<세션 ID>.json
  for (const g of garbage) assert.equal(cleanQueueEntry(g), null);
  const q = { sessionId: "s1", transcriptPath: "/t/s1.jsonl", cwd: "/w", at: 5, want: "manual", title: "제목", revive: true };
  assert.deepEqual(cleanQueueEntry({ ...q }), q);
  assert.deepEqual(cleanQueueEntry({ ...q }, "s1"), q);
  assert.equal(cleanQueueEntry({ ...q }, "s2"), null, "파일 이름과 세션 ID 가 다름");
  for (const id of ["../x", "a/b", "a\\b", "..", "__proto__", "", 5, null]) assert.equal(cleanQueueEntry({ ...q, sessionId: id }), null, String(id));
  assert.equal(cleanQueueEntry({ ...q, transcriptPath: 3 }), null);
  assert.equal(cleanQueueEntry({ ...q, transcriptPath: "" }), null);
  assert.deepEqual(cleanQueueEntry({ sessionId: "s1", transcriptPath: "/t", cwd: 3, at: "now", want: "rm -rf", title: 7, revive: "yes" }), { sessionId: "s1", transcriptPath: "/t", cwd: null, at: 0 });
  ok("대기열 항목: 세션 ID 는 경로 탈출이 안 되는 이름만(파일 이름과 같아야), 대화 기록 경로가 없으면 버림, want 는 manual·resume 만");

  // tokens.json
  for (const g of garbage) assert.deepEqual(cleanTokens(g), {});
  assert.deepEqual(cleanTokens({ github: { token: "ghp_12345678", savedAt: "t" }, "gitlab:gitlab.com": { token: "short" }, "gitlab:x": { token: "bad token\n123" }, other: "x", n: { token: 12345678, savedAt: 1 } }), { github: { token: "ghp_12345678", savedAt: "t" } });
  assert.equal(Object.getPrototypeOf(cleanTokens(JSON.parse('{"__proto__": {"token": "ghp_12345678"}}'))), Object.prototype);
  ok("tokens.json: 객체가 아니면 빈 목록, 형식에 맞는 토큰만 (savedAt 은 문자열만)");

  // 깨진 파일이 실제로 놓여 있어도 읽는 쪽이 멈추지 않는다
  const H = process.env.TENSEI_HOME;
  fs.mkdirSync(path.join(H, "locks"), { recursive: true });
  const files = ["config.json", "state.json", "schedule.json", "tokens.json", path.join("locks", "unit-garbage.lock")];
  try {
    for (const body of ["null", "5", '"x"', "[1,2]", "{\"machine\": \"../evil\", \"backend\": 3}", "{"]) {
      for (const f of files) fs.writeFileSync(path.join(H, f), body);
      const cfg = loadConfig();
      assert.ok(isStoreName(cfg.machine) || cfg.machine === os.hostname(), "컴퓨터 이름");
      assert.notEqual(cfg.machine, "../evil");
      assert.deepEqual(loadState(), body.startsWith("{\"") ? { machine: "../evil" } : {}, "문자열 값만 남는다");
      assert.equal(typeof lockHolder("unit-garbage"), "object");
    }
  } finally {
    for (const f of files) fs.rmSync(path.join(H, f), { force: true });
  }
  ok("깨진 config.json·state.json·잠금 파일이 놓여 있어도 loadConfig·loadState·lockHolder 가 멈추지 않음");
}

// CLI: 터미널이 아니면(훅·MCP·CI) 토큰을 묻지 않고 설치·로그인 안내로 끝낸다
{
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-cli-"));
  try {
    const env = { ...process.env, TENSEI_HOME: path.join(T, ".tensei"), TENSEI_LANG: "en", PATH: "", Path: "", TENSEI_GITHUB_API: "http://127.0.0.1:9" };
    for (const k of ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) delete env[k];
    let err;
    try {
      execFileSync(process.execPath, [fileURLToPath(new URL("../bin/tensei.mjs", import.meta.url)), "init", "--machine", "pcA", "--backend", "github"], { env, input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30000 });
    } catch (e) {
      err = e;
    }
    assert.ok(err, "토큰 없이 통과함");
    assert.match(err.stderr, /No GitHub token \(gh was not found\)/);
    assert.ok(!/Paste the token/.test(err.stderr), "터미널이 아닌데 토큰을 물음");
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
}
ok("CLI: 터미널이 아니면 토큰을 묻지 않고 gh 설치·로그인 안내로 끝냄");

// ---------- 설정은 불러올 때가 아니라 부를 때 읽는다 (lib/env.mjs) ----------
// 한 프로세스 안에서 TENSEI_HOME 과 기준값 환경 변수를 바꿔 가며, 다음 호출부터 바로 따르는지 확인한다.
// 임시 폴더에서만. 끝나면 환경 변수를 되돌린다.
{
  const E = await import("../lib/env.mjs");
  const core = await import("../lib/core.mjs");
  const L = await import("../lib/local.mjs");
  const Q = await import("../lib/upload/queue.mjs");
  const { commitWait, clockLabel } = await import("../lib/upload/schedule.mjs");
  const { largeSessions } = await import("../lib/upload/manual.mjs");
  const { gitlabStore } = await import("../lib/stores.mjs");
  const envKeys = ["TENSEI_HOME", "TENSEI_MACHINE", "TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO", "TENSEI_CLAUDE_HOME", "TENSEI_LARGE_BYTES", "TENSEI_BATCH_BYTES", "TENSEI_COMMIT_FILES", "TENSEI_HOOK_WAIT_MS", "TENSEI_MIN_COMMIT_GAP_MS", "TENSEI_DEFERRED_POLL_MS", "TENSEI_CLOCK_OFFSET_MS", "TENSEI_GITHUB_API", "TENSEI_GITLAB_API", "TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const H0 = process.env.TENSEI_HOME;
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-env-"));
  const A = path.join(T, "homeA"), B = path.join(T, "homeB");
  let lock = null, forge = null;
  try {
    for (const k of envKeys) if (k !== "TENSEI_HOME") delete process.env[k];
    for (const [h, m] of [[A, "pcEnvA"], [B, "pcEnvB"]]) {
      fs.mkdirSync(h, { recursive: true });
      fs.writeFileSync(path.join(h, "config.json"), JSON.stringify({ machine: m }));
    }

    // 1. TENSEI_HOME: 설정·로그·잠금·대기열·뺀 세션 목록이 바꾼 폴더를 바로 따른다
    process.env.TENSEI_HOME = A;
    assert.equal(E.tenseiHome(), A);
    assert.equal(core.configPath(), path.join(A, "config.json"));
    assert.equal(core.CONFIG_PATH, path.join(H0, "config.json"), "예전 이름 CONFIG_PATH 는 불러올 때의 값 그대로");
    assert.equal(core.loadConfig().machine, "pcEnvA");
    L.log("unit-env A");
    lock = await L.acquireLock("unit-env");
    assert.ok(lock, "잠금을 못 잡음");
    assert.ok(L.lockHolder("unit-env"));
    Q.enqueue({ sessionId: "s-env", transcriptPath: path.join(T, "none.jsonl"), cwd: null });
    assert.deepEqual(Q.queued(), ["s-env.json"]);
    core.setExcluded("s-excl", true);
    assert.ok(core.isExcluded("s-excl"));

    process.env.TENSEI_HOME = B;
    assert.equal(core.configPath(), path.join(B, "config.json"));
    assert.equal(core.loadConfig().machine, "pcEnvB");
    assert.equal(L.lockHolder("unit-env"), null, "다른 HOME 의 잠금을 봄");
    assert.deepEqual(Q.queued(), [], "다른 HOME 의 대기열을 봄");
    assert.ok(!core.isExcluded("s-excl"), "다른 HOME 의 뺀 세션 목록을 봄");
    L.log("unit-env B");
    assert.match(fs.readFileSync(path.join(A, "logs", "upload.log"), "utf8"), /unit-env A/);
    assert.match(fs.readFileSync(path.join(B, "logs", "upload.log"), "utf8"), /unit-env B/);
    assert.ok(!/unit-env B/.test(fs.readFileSync(path.join(A, "logs", "upload.log"), "utf8")), "바꾸기 전 HOME 에 로그를 씀");
    assert.ok(fs.existsSync(path.join(A, "locks", "unit-env.lock")) && !fs.existsSync(path.join(B, "locks")));

    // 잠금은 잡을 때의 파일을 놓는다 (그 사이 HOME 이 바뀌어도)
    lock.release();
    lock = null;
    assert.ok(!fs.existsSync(path.join(A, "locks", "unit-env.lock")), "잡은 잠금을 놓지 않음");
    process.env.TENSEI_HOME = A;
    assert.deepEqual(Q.queued(), ["s-env.json"]);
    assert.ok(core.isExcluded("s-excl"));
    ok("TENSEI_HOME 을 한 프로세스 안에서 바꾸면 설정·로그·잠금·대기열·뺀 세션 목록이 다음 호출부터 바로 따름 (CONFIG_PATH 는 예전 값)");

    // 2. 기준값: 부를 때마다 읽고, 예전 규칙(|| 와 ??)과 기본값을 그대로 지킨다
    assert.equal(E.hookWaitMs(), 1500);
    process.env.TENSEI_HOOK_WAIT_MS = "0";
    assert.equal(E.hookWaitMs(), 0, "0 도 그대로 써야 함 (??)");
    process.env.TENSEI_HOOK_WAIT_MS = "200";
    assert.equal(E.hookWaitMs(), 200);
    assert.equal(E.deferredPollMs(), 60 * 1000);
    process.env.TENSEI_DEFERRED_POLL_MS = "200";
    assert.equal(E.deferredPollMs(), 200);
    assert.equal(E.batchBytes(), 4 * 1024 * 1024);
    process.env.TENSEI_BATCH_BYTES = "0";
    assert.equal(E.batchBytes(), 4 * 1024 * 1024, "0 이면 기본값 (||)");
    assert.equal(E.commitFiles(), 100);
    process.env.TENSEI_COMMIT_FILES = "3";
    assert.equal(E.commitFiles(), 3);
    assert.equal(core.largeBytes(), 50 * 1024 * 1024);
    process.env.TENSEI_LARGE_BYTES = "abc";
    assert.equal(core.largeBytes(), 50 * 1024 * 1024, "숫자가 아니면 기본값");

    // 커밋 사이 최소 간격: 환경 변수를 바꾸면 commitWait 가 바로 따른다. 시각과 간격은 인자로도 줄 수 있다.
    assert.equal(commitWait({ lastCommitAt: 1000 }, 1000), 60 * 1000);
    process.env.TENSEI_MIN_COMMIT_GAP_MS = "0";
    assert.equal(commitWait({ lastCommitAt: 1000 }, 1000), 0);
    process.env.TENSEI_MIN_COMMIT_GAP_MS = "5000";
    assert.equal(commitWait({ lastCommitAt: 1000 }, 3000), 3000);
    assert.equal(commitWait({ lastCommitAt: 1000 }, 3000, 10 * 1000), 8000);
    assert.equal(commitWait({ lastCommitAt: 1000, backoffUntil: 20 * 1000 }, 3000), 17 * 1000, "요청 한도로 쉬는 시간이 더 길면 그쪽");

    // 일정용 시계: TENSEI_CLOCK_OFFSET_MS 를 바꾸면 clock() 과 clockLabel 의 '오늘' 이 바로 따른다
    const before = Date.now();
    process.env.TENSEI_CLOCK_OFFSET_MS = String(3 * 24 * 60 * 60 * 1000);
    const c = L.clock();
    assert.ok(c - before >= 3 * 24 * 60 * 60 * 1000 && c - Date.now() <= 3 * 24 * 60 * 60 * 1000, "시계를 돌리지 않음");
    const d = new Date(2026, 4, 7, 9, 5);
    assert.equal(clockLabel(d.toISOString(), d.getTime()), "09:05", "같은 날이면 시각만");
    assert.equal(clockLabel(d.toISOString(), d.getTime() + 2 * 24 * 60 * 60 * 1000), "05-07 09:05", "다른 날이면 날짜도");
    const nowIso = new Date().toISOString();
    assert.match(clockLabel(nowIso), /^\d\d-\d\d \d\d:\d\d$/, "돌린 시계로는 지금이 '오늘' 이 아님");
    delete process.env.TENSEI_CLOCK_OFFSET_MS;
    assert.match(clockLabel(nowIso), /^\d\d:\d\d$/);
    ok("기준값(훅 대기·예약 확인·GitLab 묶음·GitHub 파일 수·큰 세션·커밋 간격·시계)을 부를 때마다 읽음 (기본값과 0 처리 그대로)");

    // 3. 큰 세션 기준: TENSEI_LARGE_BYTES 를 바꾸면 largeSessions 가 바로 따른다 (기준은 인자로도)
    const claude = path.join(T, ".claude");
    const sid1 = "aaaaaaaa-0000-4000-8000-000000000001", sid2 = "aaaaaaaa-0000-4000-8000-000000000002";
    for (const [id, n] of /** @type {[string, number][]} */ ([[sid1, 3000], [sid2, 1500]])) {
      const f = path.join(claude, "projects", "C--work", `${id}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ type: "user", cwd: "C:\\work", message: { role: "user", content: "x".repeat(n) } }) + "\n");
    }
    const cfg = { ...core.loadConfig(), backend: "folder", store: path.join(T, "store"), claudeHome: claude };
    delete process.env.TENSEI_LARGE_BYTES;
    assert.deepEqual(largeSessions(cfg).sessions, [], "기본 기준(50MB)에서는 큰 세션이 없어야 함");
    assert.equal(largeSessions(cfg).threshold, 50 * 1024 * 1024);
    process.env.TENSEI_LARGE_BYTES = "2048";
    assert.deepEqual(largeSessions(cfg).sessions.map((s) => s.sessionId), [sid1]);
    process.env.TENSEI_LARGE_BYTES = "1024";
    assert.deepEqual(largeSessions(cfg).sessions.map((s) => s.sessionId), [sid1, sid2], "큰 것부터");
    assert.deepEqual(largeSessions(cfg, { threshold: 1e9 }).sessions.map((s) => s.sessionId), [], "인자로 준 기준");
    assert.equal(largeSessions(cfg, { threshold: 1e9 }).threshold, 1e9);
    ok("큰 세션: TENSEI_LARGE_BYTES 를 바꾸면 largeSessions 가 바로 따름 (기준은 인자로도)");

    // 4. GitLab: API 주소와 묶음 크기(TENSEI_BATCH_BYTES)를 저장소를 열 때·파일을 더할 때 읽는다
    forge = await startMockForge();
    forge.repos.set("me/unit-env", { private: true, files: new Map(), head: null });
    process.env.GITLAB_TOKEN = "gl-token";
    process.env.TENSEI_GITLAB_API = `${forge.base}/gl/api/v4/`;
    assert.equal(E.gitlabApi("example.com"), `${forge.base}/gl/api/v4`, "끝의 / 를 빼야 함");
    assert.equal(E.gitlabApi("example.com", "https://x/api/"), "https://x/api");
    const store = gitlabStore({ repo: "me/unit-env" });
    const writeThree = async () => {
      const commits = [];
      const b = store.batch({ onCommit: (ci) => commits.push(ci.intermediate) });
      for (const i of [1, 2, 3]) await b.put(`f${i}.txt`, Buffer.alloc(10, i));
      await b.commit();
      return commits;
    };
    process.env.TENSEI_BATCH_BYTES = "15";
    assert.deepEqual(await writeThree(), [true, true, false], "작은 묶음 크기로 나눠 커밋하지 않음");
    delete process.env.TENSEI_BATCH_BYTES;
    assert.deepEqual(await writeThree(), [false], "기본 묶음 크기인데 나눠 커밋함");
    assert.equal(forge.repos.get("me/unit-env").files.size, 3);
    delete process.env.TENSEI_GITLAB_API;
    assert.equal(E.gitlabApi(null), "https://gitlab.com/api/v4");
    assert.equal(E.githubApi(), "https://api.github.com");
    process.env.TENSEI_GITHUB_API = "http://127.0.0.1:9/gh/";
    assert.equal(E.githubApi(), "http://127.0.0.1:9/gh");
    ok("GitLab: API 주소·묶음 크기를 부를 때 읽음 (TENSEI_BATCH_BYTES 를 바꾸면 다음 묶음부터 나눠 커밋)");
  } finally {
    lock?.release();
    await forge?.close();
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(T, { recursive: true, force: true });
  }
}

// ---------- 올릴 파일 정하기 (planUnits): 묶음·낱 조각, 이어 붙은 끝부분, 새로 찬 묶음, 예전 형식에서 옮기기 ----------
{
  const { planUnits, CHUNK, PACK, FORMAT } = await import("../lib/core.mjs");
  const { hash } = await import("../lib/core/format.mjs");
  // 조각은 길이만 본다 (내용은 해시로 대신한다)
  const parts = (n, tail) => Array.from({ length: n }, (_, i) => /** @type {Buffer} */ (/** @type {any} */ ({ length: i === n - 1 && tail !== undefined ? tail : CHUNK })));
  const hs = (n, tag = "") => Array.from({ length: n }, (_, i) => `h${i}${tag}`);
  const keys = (r) => r.need.map((u) => u.key);
  const packHash = (h, g) => hash(Buffer.from(h.slice(g * PACK, g * PACK + PACK).join(",")));

  // 1. 새 세션 (지난 기록 없음): 묶음이 차지 않으면 낱 조각 모두, 원문 크기 그대로
  let r = planUnits(parts(3, 100), hs(3), null);
  assert.equal(r.packed, 0);
  assert.deepEqual(r.committedHashes, []);
  assert.deepEqual(keys(r), ["s0", "s1", "s2"]);
  assert.deepEqual(r.need.map((u) => [u.chunks, u.raw]), [[[0], CHUNK], [[1], CHUNK], [[2], 100]]);
  assert.deepEqual(r.unitHash, { s0: "h0", s1: "h1", s2: "h2" });

  // 새 세션인데 다 찬 조각이 16개를 넘으면 앞 16개는 묶음 하나로
  r = planUnits(parts(PACK + 2, 7), hs(PACK + 2), undefined);
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0", `s${PACK}`, `s${PACK + 1}`]);
  assert.deepEqual(r.need[0].chunks, Array.from({ length: PACK }, (_, i) => i));
  assert.equal(r.need[0].raw, PACK * CHUNK);
  assert.equal(r.unitHash.p0, packHash(hs(PACK + 2), 0));
  assert.ok(!("s0" in r.unitHash), "묶음에 들어간 낱 조각이 남음");

  // 조각이 정확히 16개 다 차 있으면 (끝부분 없음) 묶음 하나뿐
  r = planUnits(parts(PACK), hs(PACK), null);
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0"]);
  ok("planUnits: 새 세션 — 낱 조각 모두, 다 찬 16개는 묶음 하나로 (묶음 해시는 조각 해시들의 해시)");

  // 2. 끝에 이어 붙음: 바뀐 마지막 조각과 새 조각만
  r = planUnits(parts(4, 50), hs(4), { fmt: FORMAT, packed: 0, hashes: ["h0", "h1", "h2-old"] });
  assert.deepEqual(keys(r), ["s2", "s3"]);
  assert.deepEqual(r.committedHashes, ["h0", "h1", "h2-old"]);
  // 아무것도 안 바뀌었으면 올릴 것이 없다
  r = planUnits(parts(4, 50), hs(4), { fmt: FORMAT, packed: 0, hashes: hs(4) });
  assert.deepEqual(keys(r), []);
  // 이미 묶음이 있고 끝부분만 바뀜: 묶음은 다시 올리지 않는다
  const h17 = hs(PACK + 1);
  r = planUnits(parts(PACK + 1, 9), h17, { fmt: FORMAT, packed: 1, hashes: [...h17.slice(0, PACK), "old"] });
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), [`s${PACK}`]);
  ok("planUnits: 이어 붙은 끝부분 — 바뀐 마지막 조각과 새 조각만, 이미 올린 묶음은 그대로");

  // 3. 새로 찬 묶음: 지난번엔 낱 조각이던 0~15 가 이번에 묶음 하나가 된다 (해시가 같아도 묶음은 올린다)
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: 0, hashes: h17.slice(0, PACK) });
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0", `s${PACK}`]);
  // 묶음 안 조각 하나가 바뀌었으면 (드묾) 그 묶음을 다시 올린다
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: 1, hashes: h17.map((h, i) => (i === 3 ? "changed" : h)) });
  assert.deepEqual(keys(r), ["p0"]);
  // 두 번째 묶음이 새로 참
  const h33 = hs(2 * PACK + 1);
  r = planUnits(parts(2 * PACK + 1, 1), h33, { fmt: FORMAT, packed: 1, hashes: h33.slice(0, 2 * PACK) });
  assert.equal(r.packed, 2);
  assert.deepEqual(keys(r), ["p1", `s${2 * PACK}`]);
  assert.equal(r.unitHash.p1, packHash(h33, 1));
  ok("planUnits: 새로 찬 묶음 — 그 묶음과 새 끝부분만, 묶음 안 조각이 바뀌면 그 묶음을 다시");

  // 4. 예전 형식에서 옮기기
  // "br" (0.4 까지, 묶음 없음): 해시가 같은 낱 조각은 그대로 두고, 다 찬 16개는 묶음으로 새로 올린다
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: "br", hashes: h17 });
  assert.deepEqual(r.committedHashes, h17);
  assert.deepEqual(keys(r), ["p0"]);
  r = planUnits(parts(3, 10), hs(3), { fmt: "br", packed: 5, hashes: hs(3) });
  assert.deepEqual(keys(r), [], "br 형식의 packed 는 보지 않아야 함");
  // ".part" (0.1·0.2 초기, 압축 없음, fmt 없음): 지난 기록과 견주지 않고 모두 새 형식으로
  r = planUnits(parts(3, 10), hs(3), { hashes: hs(3) });
  assert.deepEqual(r.committedHashes, []);
  assert.deepEqual(keys(r), ["s0", "s1", "s2"]);
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: "part", packed: 1, hashes: h17 });
  assert.deepEqual(keys(r), ["p0", `s${PACK}`]);
  // 지난 기록의 packed 가 이상한 값이면 0 으로 (묶음을 다시 올린다)
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: "x", hashes: h17 });
  assert.deepEqual(keys(r), ["p0"]);
  ok("planUnits: 예전 형식에서 옮기기 — br 은 같은 낱 조각을 두고 묶음만, .part 는 모두 새로, 이상한 packed 는 0");
}

console.log("\n단위 테스트 통과");
