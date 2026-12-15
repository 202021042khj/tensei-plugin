import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { startMockForge } from "../mock-forge.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 설정은 불러올 때가 아니라 부를 때 읽는다 (lib/env.mjs) ----------
// 한 프로세스 안에서 TENSEI_HOME 과 기준값 환경 변수를 바꿔 가며, 다음 호출부터 바로 따르는지 확인한다.
// 임시 폴더에서만. 끝나면 환경 변수를 되돌린다.
test("설정은 불러올 때가 아니라 부를 때 읽는다 (lib/env.mjs)", async () => {
  const E = await import("../../lib/env.mjs");
  const core = await import("../../lib/core.mjs");
  const L = await import("../../lib/local.mjs");
  const Q = await import("../../lib/upload/queue.mjs");
  const { commitWait, clockLabel } = await import("../../lib/upload/schedule.mjs");
  const { largeSessions } = await import("../../lib/upload/manual.mjs");
  const { gitlabStore } = await import("../../lib/stores.mjs");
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
});
