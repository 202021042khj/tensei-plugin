// 세션 제목: /rename·Claude Code 제목, 붙인 제목, 대시보드에서 바꾸기·지우기. GitHub·GitLab.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useForge, root, cwdB, line, ok, mcpCall, cleanup, workersIdle, twoPcs, transcript, say } from "../helpers/e2e.mjs";

const forge = await useForge();

// 세션 제목: /rename(custom-title)·Claude Code 제목을 쓰고, 붙인 제목은 다음 백업에도 남고, 대시보드에서 바꾸기·지우기 (이 PC의 세션만)
async function titles(backend) {
  forge.repos.clear();
  const { T, A, B, run, raw } = await twoPcs(backend, `titles-${backend}`);
  try {
    console.log(`\n[${backend}, 세션 제목]`);
    const commits = () => forge.stats.commits;
    const rec = (input, o) => fs.appendFileSync(input.transcript_path, line(o));
    const listed = async (E, m = "pcA") => {
      const r = await mcpCall(E, "tensei_list_sessions", { machine: m });
      assert.equal(r.isError, false, r.text);
      return Object.fromEntries(r.json.map((s) => [s.sessionId, [s.title, s.titleSource]]));
    };

    const t1 = transcript(A, "t1", "첫 요청으로 된 제목");
    const t2 = transcript(A, "t2", "둘째 세션 첫 요청");
    rec(t2, { type: "ai-title", aiTitle: "Claude 가 지은 제목", sessionId: "t2" });
    await run(A, "upload", "t1");
    await run(A, "upload", "t2");
    assert.deepEqual(await listed(A), { t1: ["첫 요청으로 된 제목", "first-message"], t2: ["Claude 가 지은 제목", "ai"] });
    // /rename 은 다음 백업에 반영된다 (마지막 것)
    rec(t1, { type: "custom-title", customTitle: "처음 이름", sessionId: "t1" });
    rec(t1, { type: "custom-title", customTitle: "로그인 버그", sessionId: "t1" });
    await run(A, "upload", "t1");
    assert.deepEqual((await listed(A)).t1, ["로그인 버그", "rename"]);
    assert.match(await run(A, "list"), /t1 +\[pcA\] +로그인 버그 +\(1개\)/);
    ok("제목: Claude Code 의 /rename(마지막 것)·자동 제목을 쓰고, 첫 요청은 그다음");

    // 붙인 제목은 /rename 보다 먼저이고, 다음 백업에도 남는다
    await run(A, "upload", "t1", "--title", "직접 붙인 제목");
    rec(t1, { type: "custom-title", customTitle: "나중 이름", sessionId: "t1" });
    say(t1, "다음 턴");
    await run(A, "upload", "t1");
    assert.deepEqual((await listed(A)).t1, ["직접 붙인 제목", "tensei"]);
    ok("붙인 제목(tensei upload --title)은 /rename 보다 먼저, 다음 백업에도 그대로");

    // 대시보드에서 바꾸기·지우기
    const { spawn } = await import("node:child_process");
    const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(40000 + Math.floor(Math.random() * 20000))], { env: A });
    try {
      const url = await new Promise((resolve, reject) => {
        let s = "";
        ui.stdout.on("data", (d) => { s += d; const m = s.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
        let err = ""; ui.stderr.on("data", (d) => { err += d; });
        ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + err)));
      });
      const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
      const call = async (body, token = t) => {
        const r = await fetch(origin + "/api/rename", { method: "POST", headers: { "X-Tensei-Token": token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
        return { status: r.status, body: /** @type {any} */ (await r.json()) };
      };
      const c0 = commits();
      assert.equal((await call({ sessionId: "t2", title: "x" }, "wrong")).status, 403);
      for (const bad of [
        { machine: "pcB", sessionId: "t2", title: "남의 세션" },
        { sessionId: "../t2", title: "경로" },
        { sessionId: "t2", title: "가".repeat(81) },
        { sessionId: "t2", title: 42 },
        { sessionId: "t2" },
        { sessionId: "nope", title: "없는 세션" },
      ]) assert.equal((await call(bad)).status, 400, `받으면 안 되는 요청: ${JSON.stringify(bad).slice(0, 60)}`);
      assert.equal(commits(), c0, "거부한 요청이 커밋함");
      const rn = await call({ machine: "pcA", sessionId: "t2", title: "  대시보드\n제목 " });
      assert.equal(rn.status, 200, JSON.stringify(rn.body));
      assert.deepEqual(rn.body, { sessionId: "t2", machine: "pcA", title: "대시보드 제목", titleSource: "tensei", changed: true });
      assert.equal(commits() - c0, 1, "제목 바꾸기는 커밋 하나");
      assert.equal((await call({ sessionId: "t2", title: "대시보드 제목" })).body.changed, false);
      assert.equal(commits() - c0, 1, "같은 제목인데 커밋함");
      // 지우면 자동 제목(여기서는 마지막 /rename)으로 돌아간다
      const cl = await call({ sessionId: "t1", title: "" });
      assert.deepEqual([cl.body.title, cl.body.titleSource], ["나중 이름", "rename"]);
    } finally {
      ui.kill();
    }
    // 대시보드에서 붙인 제목도 다음 백업에 남고, 저장소에는 암호문만 있다
    say(t2, "대시보드 뒤의 턴");
    await run(A, "upload", "t2");
    assert.deepEqual(await listed(A), { t1: ["나중 이름", "rename"], t2: ["대시보드 제목", "tensei"] });
    for (const [k, b] of raw.files()) assert.ok(!b.includes(Buffer.from("대시보드 제목")) && !b.includes(Buffer.from("나중 이름")), `저장소에 평문 제목: ${k}`);
    // 다른 PC에서도 같은 제목으로 보이고, 이어받으면 붙인 제목이 따라간다
    assert.deepEqual(await listed(B), { t1: ["나중 이름", "rename"], t2: ["대시보드 제목", "tensei"] });
    await run(B, "pull", "pcA", "t2", "--cwd", cwdB);
    assert.deepEqual((await listed(B, "pcB")).t2, ["대시보드 제목", "tensei"]);
    ok("대시보드 제목 바꾸기: 토큰·이 PC의 세션·80자 확인, 커밋 하나(같으면 없음), 지우면 자동 제목, 다음 백업·이어받기에도 남음, 저장소엔 암호문만");
    await workersIdle(A);
    await workersIdle(B);
  } finally {
    cleanup(T);
  }
}

describe("세션 제목", () => {
  for (const b of ["github", "gitlab"]) {
    test(`[${b}] /rename·자동 제목, 붙인 제목은 다음 백업에도, 대시보드에서 바꾸기·지우기`, () => titles(b));
  }
});
