import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import os from "node:os";
import path from "node:path";
import { loadConfig, loadState } from "../../lib/core.mjs";
import { cleanLockInfo, isStoreName, lockHolder } from "../../lib/local.mjs";
import { cleanConfigFile } from "../../lib/core/config.mjs";
import { cleanProgress, cleanState, cleanUploadState } from "../../lib/core/state.mjs";
import { cleanSchedule, cleanScheduleEntry } from "../../lib/upload/schedule.mjs";
import { cleanQueueEntry } from "../../lib/upload/queue.mjs";
import { cleanTokens } from "../../lib/stores/tokens.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- ~/.tensei 의 로컬 JSON 파일: 사람이 고쳤거나 쓰다 끊긴 파일도 형식을 확인하고 안전한 기본값으로 ----------
test("~/.tensei 의 로컬 JSON 파일: 형식을 확인하고 안전한 기본값으로", async () => {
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
});

// CLI: 터미널이 아니면(훅·MCP·CI) 토큰을 묻지 않고 설치·로그인 안내로 끝낸다
test("CLI: 터미널이 아니면 토큰을 묻지 않고 설치·로그인 안내로 끝낸다", async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-cli-"));
  try {
    const env = { ...process.env, TENSEI_HOME: path.join(T, ".tensei"), TENSEI_LANG: "en", PATH: "", Path: "", TENSEI_GITHUB_API: "http://127.0.0.1:9" };
    for (const k of ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"]) delete env[k];
    let err;
    try {
      execFileSync(process.execPath, [fileURLToPath(new URL("../../bin/tensei.mjs", import.meta.url)), "init", "--machine", "pcA", "--backend", "github"], { env, input: "", encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], timeout: 30000 });
    } catch (e) {
      err = e;
    }
    assert.ok(err, "토큰 없이 통과함");
    assert.match(err.stderr, /No GitHub token \(gh was not found\)/);
    assert.ok(!/Paste the token/.test(err.stderr), "터미널이 아닌데 토큰을 물음");
  } finally {
    fs.rmSync(T, { recursive: true, force: true });
  }
  ok("CLI: 터미널이 아니면 토큰을 묻지 않고 gh 설치·로그인 안내로 끝냄");
});
