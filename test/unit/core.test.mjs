import "../helpers/unit-env.mjs";
// lib/core.mjs 의 작은 함수들: 자동 백업 간격, 슬래시 명령(스킬), 세션 제목, 이어받기 명령, 대화 미리보기, PC의 운영체제·홈 폴더
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { PREVIEW_TURNS, cleanDevice, thisDevice, cleanTitle, intervalLabel, parseInterval, previewLocalFile, previewTurns, resolveTitle, resumeCommand, splitMoved, timeAgo, transcriptTitle } from "../../lib/core.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 자동 백업 간격: 0(끄기) 또는 15~1440 분의 정수만 ----------
test("자동 백업 간격: 0(끄기) 또는 15~1440 분의 정수만", async () => {

  for (const [v, n] of [["0", 0], [0, 0], ["15", 15], [30, 30], [" 60 ", 60], ["1440", 1440]]) assert.equal(parseInterval(v), n);
  for (const bad of ["", null, undefined, "14", 14, "1441", "-1", "1.5", 1.5, "abc", "60m", "1e2", true, [], {}]) assert.throws(() => parseInterval(bad), /0\(끄기\) 또는 15~1440/);
  assert.deepEqual([0, 30, 60, 120, 1440, 90].map(intervalLabel), ["꺼짐", "30분마다", "1시간마다", "2시간마다", "하루에 한 번", "90분마다"]);
  ok("간격 값 확인과 표시");

  const now = Date.parse("2026-12-10T12:00:00Z");
  const ago = (ms) => timeAgo(new Date(now - ms).toISOString(), now);
  assert.deepEqual([ago(10e3), ago(12 * 60e3), ago(3 * 3600e3), ago(3 * 86400e3)], ["방금", "12분 전", "3시간 전", "3일 전"]);
  assert.equal(timeAgo(undefined, now), "알 수 없음");
  ok("마지막 백업이 얼마나 됐는지 (방금 / N분 전 / N시간 전 / N일 전)");
});

// ---------- 슬래시 명령(스킬) ----------
test("슬래시 명령(스킬)", async () => {

  const skill = (name) => {
    const text = fs.readFileSync(new URL(`../../skills/${name}/SKILL.md`, import.meta.url), "utf8");
    const [, head, body] = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
    const meta = Object.fromEntries(head.split(/\r?\n/).map((l) => l.match(/^([\w-]+):\s*(.*)$/)).filter(Boolean).map(([, k, v]) => [k, v.replace(/^"(.*)"$/, "$1")]));
    return { meta, body };
  };
  const PREFIX = "mcp__plugin_tensei_tensei__";
  const listed = execFileSync(process.execPath, [fileURLToPath(new URL("../../bin/mcp-server.mjs", import.meta.url))], {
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
});


test("세션 제목 정리", async () => {
  assert.equal(cleanTitle("  로그인\n버그\t수정  "), "로그인 버그 수정");
  assert.equal(cleanTitle("x".repeat(200)).length, 80);
  for (const v of ["", "   ", "\n", null, undefined, 42]) assert.equal(cleanTitle(v), null);
  ok("세션 제목 정리 (줄바꿈·제어 문자 → 공백, 80자, 빈 제목은 없음)");
});


// 세션 제목: 붙인 제목 > /rename(custom-title) > Claude Code 제목(ai-title) > 요약(summary) > 첫 요청 > (제목 없음)
test("세션 제목: 붙인 제목 > /rename > Claude Code 제목 > 요약 > 첫 요청", async () => {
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
  ok("세션 제목: 붙인 제목 > /rename > Claude Code 제목 > 요약 > 첫 요청, 붙인 제목만 다음 백업에도 남음, 예전 인덱스 호환");
});

// ---------- 이어받기 명령: 다른 PC가 올린 작업 폴더로 셸 명령을 만들지 않는다 ----------
test("이어받기 명령: 다른 PC가 올린 작업 폴더로 셸 명령을 만들지 않는다", async () => {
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
  ok("이어받기 명령: 셸이 해석하는 문자가 든 작업 폴더는 cd 없이, 세션 ID 는 형식 확인");
});

// ---------- 대화 미리보기: 사람의 말과 Claude 의 답·도구만, 이어지는 Claude 줄은 한 차례로 ----------
test("대화 미리보기: 사람의 말과 Claude 의 답·도구만, 이어지는 Claude 줄은 한 차례로", async () => {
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
  ok("대화 미리보기: 도구 결과·생각·서브에이전트·태그 글은 빼고 최근 차례만");
});

// ---------- PC의 운영체제·홈 폴더 (index.device) ----------
test("PC의 운영체제·홈 폴더 (index.device)", async () => {
  assert.deepEqual(thisDevice(), { platform: process.platform, home: os.homedir() });
  assert.deepEqual(cleanDevice(undefined), { platform: null, home: null }, "예전 PC(기록 없음)는 null");
  assert.deepEqual(cleanDevice({ platform: "darwin", home: "/Users/x" }), { platform: "darwin", home: "/Users/x" });
  assert.deepEqual(cleanDevice({ platform: 3, home: "" }), { platform: null, home: null }, "형식이 틀린 값은 null");
  assert.deepEqual(cleanDevice("x"), { platform: null, home: null });
  console.log("✓ PC의 운영체제·홈 폴더: thisDevice, 예전·깨진 기록은 null");
});

test("넘어간 세션 나누기: movedTo 가 있는 것만 빼고, 넘어간 PC는 한 번씩", () => {
  const list = [
    { sessionId: "a", holder: "pcA" },
    { sessionId: "b", holder: "pcB", movedTo: "pcB" },
    { sessionId: "c", holder: "pcB", movedTo: "pcB" },
    { sessionId: "d", holder: "pcC", from: "pcB" },
    { sessionId: "e", holder: "pcC", movedTo: "pcC" },
  ];
  const r = splitMoved(list);
  assert.deepEqual(r.shown.map((s) => s.sessionId), ["a", "d"]);
  assert.deepEqual(r.moved.map((s) => s.sessionId), ["b", "c", "e"]);
  assert.deepEqual(r.holders, ["pcB", "pcC"]);
  assert.deepEqual(splitMoved([]), { shown: [], moved: [], holders: [] });
  ok("넘어간 세션 나누기");
});
