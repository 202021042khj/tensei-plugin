// 대시보드에서 토큰 바꾸기 (POST /api/token)·저장소 바꾸기 (POST /api/store). 예전 test/e2e.mjs 의 tokenChange·storeChange.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useForge, root, ok, cleanup, mcpCall, workersIdle, decodeCode, twoPcs, transcript } from "../helpers/e2e.mjs";

const forge = await useForge();

// 토큰 바꾸기 (대시보드 POST /api/token): 틀린·읽기만 되는 토큰은 저장하지 않고, 쓸 수 있는 토큰은 ~/.tensei/tokens.json 에 저장해
// 환경 변수보다 먼저 쓴다. 계정 캐시를 새 계정으로 바꾸고, 상태에는 출처와 끝 4글자만. 응답 어디에도 토큰 값이 없다.
async function tokenChange(backend) {
  forge.repos.clear();
  const { T, A, B, run } = await twoPcs(backend, `token-${backend}`);
  try {
    console.log(`\n[${backend}, 토큰 바꾸기]`);
    const p = backend === "github" ? "gh" : "gl";
    const envVar = backend === "github" ? "GITHUB_TOKEN" : "GITLAB_TOKEN";
    const tokensFile = path.join(B.TENSEI_HOME, "tokens.json");
    const secrets = [`${p}-wrong-token`, `${p}-read-token`, `${p}-readscope-token`, `${p}-other-token`];
    const { spawn } = await import("node:child_process");
    const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(40000 + Math.floor(Math.random() * 20000))], { env: B });
    let uiOut = "";
    try {
      const url = await new Promise((resolve, reject) => {
        ui.stdout.on("data", (d) => { uiOut += d; const m = uiOut.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
        ui.stderr.on("data", (d) => { uiOut += d; });
        ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + uiOut)));
      });
      const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
      const call = async (method, pth, body, token = t) => {
        const r = await fetch(origin + pth, { method, headers: { "X-Tensei-Token": token, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
        const text = await r.text();
        for (const s of secrets) assert.ok(!text.includes(s), `응답에 토큰이 들어감: ${pth}`);
        return { status: r.status, body: JSON.parse(text) };
      };

      assert.deepEqual((await call("GET", "/api/status")).body.token, { source: envVar, dedicated: false, saved: false, last4: "oken" });
      assert.equal((await call("GET", "/api/account")).body.login, "me");

      // 대시보드 토큰 없이는 안 된다
      assert.equal((await call("POST", "/api/token", { backend, token: `${p}-other-token` }, "wrong")).status, 403);
      // 실패: 형식·종류·틀린 토큰·쓰기 권한. 아무것도 저장하지 않는다.
      const fails = [
        [{}, "BACKEND_INVALID"],
        [{ backend: "folder", token: `${p}-other-token` }, "BACKEND_INVALID"],
        [{ backend, token: "" }, "TOKEN_EMPTY"],
        [{ backend, token: "  " }, "TOKEN_EMPTY"],
        [{ backend, token: "a b c d e f g h" }, "TOKEN_INVALID"],
        [{ backend, token: `${p}-wrong-token` }, "TOKEN_INVALID"],
        [{ backend, token: `${p}-read-token` }, "TOKEN_NO_WRITE"],
        ...(backend === "gitlab" ? [[{ backend, token: "gl-readscope-token" }, "TOKEN_NO_WRITE"], [{ backend, token: "gl-other-token", host: "gitlab.com@evil.example" }, "GITLAB_HOST_INVALID"]] : []),
      ];
      for (const [body, code] of fails) {
        const r = await call("POST", "/api/token", body);
        assert.equal(r.status, 400, `${code}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.code, code, JSON.stringify(r.body));
        assert.ok(r.body.error);
      }
      assert.deepEqual((await call("POST", "/api/token", { backend, token: `${p}-read-token` })).body.params, { backend, repo: "me/tensei-sessions" });
      assert.deepEqual((await call("POST", "/api/token", { backend, token: `${p}-wrong-token` })).body.params, { backend, status: 401 });
      assert.ok(!fs.existsSync(tokensFile), "확인에 실패했는데 토큰을 저장함");
      assert.equal((await call("GET", "/api/status")).body.token.saved, false);
      ok("실패: 형식·종류·틀린 토큰(401)·쓰기 권한 없음, 아무것도 저장하지 않고 응답에 토큰 없음");

      // 성공: 새 계정이 바로 보인다 (계정 캐시를 버리고 새 값으로)
      const site = backend === "github" ? "https://github.com" : `https://${new URL(forge.base).host}`;
      const okRes = await call("POST", "/api/token", { backend, token: `${p}-other-token` });
      assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
      assert.deepEqual(okRes.body.token, { source: "tensei", dedicated: true, saved: true, last4: "oken" });
      assert.deepEqual(okRes.body.account, {
        backend, login: "other", name: "Other Person", profileUrl: `${site}/other`, source: "user",
        avatarUrl: backend === "github" ? "https://avatars.githubusercontent.com/u/1?v=4" : `${site}/uploads/-/system/user/avatar/1/avatar.png`,
      });
      const before = forge.stats.requests;
      assert.deepEqual((await call("GET", "/api/account")).body, okRes.body.account, "계정 캐시가 예전 계정 그대로");
      assert.equal(forge.stats.requests, before, "바꾼 뒤 계정을 다시 물음");
      assert.deepEqual((await call("GET", "/api/status")).body.token, { source: "tensei", dedicated: true, saved: true, last4: "oken" });
      assert.ok(fs.existsSync(tokensFile));
      if (process.platform !== "win32") assert.equal(fs.statSync(tokensFile).mode & 0o777, 0o600);
      assert.ok(!fs.existsSync(path.join(A.TENSEI_HOME, "tokens.json")), "다른 PC에 저장됨");
      assert.ok(!uiOut.includes(`${p}-other-token`), "대시보드 출력에 토큰이 찍힘");
      ok("성공: tokens.json 에 저장(다른 곳엔 없음), 응답·상태에는 출처와 끝 4글자만, 계정 캐시를 새 계정으로");
    } finally {
      ui.kill();
    }
    assert.ok(!uiOut.includes(`${p}-other-token`), "대시보드 출력에 토큰이 찍힘");
    const logs = path.join(B.TENSEI_HOME, "logs");
    for (const f of (fs.existsSync(logs) ? fs.readdirSync(logs, { recursive: true, encoding: "utf8" }) : []).filter((f) => f.endsWith(".log")))
      assert.ok(!fs.readFileSync(path.join(logs, f), "utf8").includes(`${p}-other-token`), "로그에 토큰이 남음");

    // 저장한 토큰이 환경 변수보다 먼저: 환경 변수 토큰이 틀려도 B 의 CLI·MCP·업로드가 된다
    const Bbad = { ...B, [envVar]: "bad-env-token" };
    const st = JSON.parse(await run(Bbad, "status"));
    assert.match(st.token, /tokens\.json.*…oken/);
    assert.ok(!JSON.stringify(st).includes(`${p}-other-token`));
    const tb = transcript(Bbad, "tk1", "저장한 토큰으로 올리기");
    assert.match(await run(Bbad, "upload", "tk1"), /✓ tk1: 저장소에 올렸습니다/);
    const ls = await mcpCall(A, "tensei_list_sessions", { machine: "pcB" });
    assert.equal(ls.isError, false, ls.text);
    assert.ok(ls.json.some((s) => s.sessionId === tb.session_id));
    // A 는 저장한 토큰이 없으니 여전히 자기 환경 변수 토큰을 쓴다
    assert.equal(JSON.parse(await run(A, "status")).token.startsWith(envVar), true);
    ok("저장한 토큰이 환경 변수보다 먼저 (틀린 환경 변수로도 올리기), 다른 PC는 그대로");
  } finally {
    cleanup(T);
  }
}

// 저장소 바꾸기 (대시보드 POST /api/store): pcB 만 같은 이름으로 새 저장소에 다시 설정한다. 새 키, 예전 저장소는 그대로,
// pcB 의 대화 기록은 모두 새 저장소로 올라간다 (자동 백업). 올리는 중이면 BUSY, 다른 키의 저장소는 연결 코드가 필요하다.
// github 은 같은 계정의 다른 저장소로, gitlab 은 폴더 저장소로 (종류가 바뀌는 경우) 바꾼다.
async function storeChange(backend) {
  forge.repos.clear();
  const { T, A, B, run, key: oldKey } = await twoPcs(backend, `store-${backend}`);
  try {
    console.log(`\n[${backend}, 저장소 바꾸기]`);
    const oldRepo = () => forge.repos.get("me/tensei-sessions");
    const repoSnap = (r) => JSON.stringify([...r.files].map(([k, v]) => [k, crypto.createHash("sha256").update(v).digest("hex")]).sort());
    // pcB: sc1 은 예전 저장소에 올렸고, sc2 는 이 PC에만 있다
    const s1 = transcript(B, "sc1", "예전 저장소에 올린 세션");
    assert.match(await run(B, "upload", "sc1"), /✓ sc1: 저장소에 올렸습니다/);
    transcript(B, "sc2", "아직 안 올린 세션");
    const before = repoSnap(oldRepo());
    const target = backend === "github" ? { backend: "github", repo: "tensei-sessions-2" } : { backend: "folder", store: path.join(T, "new-store") };
    const configFile = path.join(B.TENSEI_HOME, "config.json");

    const { spawn } = await import("node:child_process");
    const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(40000 + Math.floor(Math.random() * 20000))], { env: B });
    let uiOut = "";
    try {
      const url = await new Promise((resolve, reject) => {
        ui.stdout.on("data", (d) => { uiOut += d; const m = uiOut.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
        ui.stderr.on("data", (d) => { uiOut += d; });
        ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + uiOut)));
      });
      const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
      const call = async (method, pth, body, token = t) => {
        const r = await fetch(origin + pth, { method, headers: { "X-Tensei-Token": token, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
        return { status: r.status, body: /** @type {any} */ (await r.json()) };
      };
      const cfgBefore = fs.readFileSync(configFile, "utf8");

      // 실패: 대시보드 토큰, 형식, 올리는 중. 설정·키·예전 저장소는 그대로
      assert.equal((await call("POST", "/api/store", target, "wrong")).status, 403);
      for (const [body, code] of [[{}, "BACKEND_INVALID"], [{ backend: "folder" }, "FOLDER_REQUIRED"], [{ backend: "github", repo: 5 }, "BAD_REQUEST"]]) {
        const r = await call("POST", "/api/store", body);
        assert.equal(r.status, 400);
        assert.equal(r.body.code, code, JSON.stringify(r.body));
        assert.ok(r.body.error);
      }
      // 업로드 잠금을 살아 있는 다른 프로세스(이 테스트)가 잡고 있으면 기다리지 않고 BUSY
      const lockFile = path.join(B.TENSEI_HOME, "locks", "worker.lock");
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now() }));
      const busy = await call("POST", "/api/store", target);
      fs.rmSync(lockFile, { force: true });
      assert.equal(busy.status, 400);
      assert.equal(busy.body.code, "BUSY");
      assert.match(busy.body.error, /올리는 중이라 저장소를 바꾸지 않았습니다/);
      assert.equal(fs.readFileSync(configFile, "utf8"), cfgBefore, "거절했는데 설정이 바뀜");
      assert.equal(forge.repos.has("me/tensei-sessions-2"), false, "거절했는데 새 저장소를 만듦");
      ok("실패: 대시보드 토큰·형식·올리는 중(BUSY), 설정과 저장소는 그대로");

      // 바꾸기
      const r = await call("POST", "/api/store", target);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(Object.keys(r.body).sort(), ["link", "status"]);
      const st = r.body.status;
      assert.equal(st.machine, "pcB", "컴퓨터 이름이 바뀜");
      assert.equal(st.configured, true);
      assert.equal(st.encrypted, true);
      assert.equal(st.backend, target.backend);
      if (backend === "github") {
        assert.equal(st.repo, "me/tensei-sessions-2");
        assert.equal(st.label, "github.com/me/tensei-sessions-2");
        assert.deepEqual(st.token, { source: "GITHUB_TOKEN", dedicated: false, saved: false, last4: "oken" });
      } else {
        assert.equal(st.store, path.resolve(target.store));
        assert.equal(st.token, null);
      }
      assert.deepEqual(Object.keys(st).sort(), Object.keys((await call("GET", "/api/status")).body).sort(), "GET /api/status 와 모양이 다름");
      assert.deepEqual(r.body.link, (await call("GET", "/api/link")).body, "GET /api/link 와 다름");
      assert.equal(r.body.link.encrypted, true);
      const linked = decodeCode(r.body.link.code);
      assert.notEqual(linked.key, oldKey, "새 저장소에 예전 키를 씀");
      assert.equal(linked.backend, target.backend);
      assert.deepEqual([...st.schedule.pending].sort(), ["sc1", "sc2"], "대화 기록을 모두 대기열에 넣지 않음");
      const aside = fs.readdirSync(B.TENSEI_HOME).filter((f) => f.startsWith("key.unused-"));
      assert.equal(aside.length, 1);
      assert.equal(fs.readFileSync(path.join(B.TENSEI_HOME, aside[0]), "utf8").trim(), oldKey, "예전 키를 남기지 않음");

      // 자동 백업이 곧바로 새 저장소에 올린다 (새 저장소는 아직 자동 백업한 적이 없다)
      await workersIdle(B, 60000, { started: true });
      const after = await call("GET", "/api/sessions?machine=pcB");
      assert.equal(after.status, 200, JSON.stringify(after.body));
      assert.deepEqual(after.body.map((s) => s.sessionId).sort(), ["sc1", "sc2"]);
      assert.ok(after.body.every((s) => s.pending === false));
      assert.deepEqual((await call("GET", "/api/machines")).body.map((m) => m.machine ?? m), ["pcB"], "새 저장소에 다른 PC가 보임");
      assert.equal(repoSnap(oldRepo()), before, "예전 저장소가 바뀜");
      ok("바꾸기: 같은 이름·새 키(예전 키 남김), 응답은 status·link, 대화 기록이 모두 새 저장소로, 예전 저장소는 그대로");

      // 다른 키를 쓰는 저장소(예전 저장소)로는 연결 코드 없이 바꾸지 않는다
      const cfgNew = fs.readFileSync(configFile, "utf8");
      const back = await call("POST", "/api/store", { backend, repo: "tensei-sessions" });
      assert.equal(back.status, 400);
      assert.equal(back.body.code, "CONNECT_CODE_REQUIRED", JSON.stringify(back.body));
      assert.deepEqual(back.body.params, { machines: [] }); // pcA 는 아직 아무것도 올리지 않았다 (pcB 자신은 빼고 센다)
      assert.equal(fs.readFileSync(configFile, "utf8"), cfgNew);
      assert.equal(repoSnap(oldRepo()), before, "예전 저장소가 바뀜");
      ok("다른 키의 저장소: CONNECT_CODE_REQUIRED, 설정은 그대로");
    } finally {
      ui.kill();
    }
    // 다른 PC(pcA)는 그대로 예전 저장소를 쓴다. 거기 pcB 의 예전 기록(sc1)도 남아 있다.
    const stA = JSON.parse(await run(A, "status"));
    assert.match(JSON.stringify(stA), /tensei-sessions(?!-2)/);
    const lsA = await mcpCall(A, "tensei_list_sessions", { machine: "pcB" });
    assert.equal(lsA.isError, false, lsA.text);
    assert.deepEqual(lsA.json.map((s) => s.sessionId), [s1.session_id]);
    // 바꾼 뒤 pcB 의 CLI 도 새 저장소를 쓴다
    assert.match(await run(B, "upload", "sc1"), /sc1/);
    assert.equal(repoSnap(oldRepo()), before, "바꾼 뒤 올리기가 예전 저장소에 감");
    ok("다른 PC는 예전 저장소 그대로, 바꾼 PC의 CLI 는 새 저장소");
  } finally {
    cleanup(T);
  }
}

// 예전 한꺼번에 돌던 순서대로: 토큰 바꾸기(github, gitlab) 다음 저장소 바꾸기(github, gitlab). 함수마다 처음에 forge.repos.clear() 로 시작한다.
describe("토큰 바꾸기", () => {
  for (const b of ["github", "gitlab"]) test(`[${b}] 틀린·읽기만 되는 토큰은 저장하지 않고, 쓸 수 있는 토큰은 tokens.json 에 저장해 환경 변수보다 먼저 쓴다`, { timeout: 300000 }, () => tokenChange(b));
});
describe("저장소 바꾸기", () => {
  for (const b of ["github", "gitlab"]) test(`[${b}] 이 PC만 같은 이름·새 키로 새 저장소에 다시 설정하고, 예전 저장소는 그대로`, { timeout: 300000 }, () => storeChange(b));
});
