// 자동 백업 간격: 저장소마다 간격당 커밋 하나, 여러 세션을 함께. 끄기, 세션 끝, 직접 올리기, 1분 안전장치.
// 예전 test/e2e.mjs 의 throttle(backend). 저장소마다 테스트 하나.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { useForge, root, cwdA, ok, sh, shAll, mcpCall, cleanup, workersIdle, waitFor, uploadNotice, twoPcs, transcript, say } from "../helpers/e2e.mjs";

const forge = await useForge();

describe("자동 백업 간격", () => {
  for (const backend of ["github", "gitlab"]) {
    test(`[${backend}] 간격당 커밋 하나, 끄기, 세션 끝, 직접 올리기, 1분 안전장치, 대시보드`, async () => {
      forge.repos.clear();
      const { T, A, run } = await twoPcs(backend, `throttle-${backend}`);
      try {
        console.log(`\n[${backend}, 자동 백업 간격]`);
        // 시계를 min 분 앞으로 돌린 환경
        const at = (E, min, extra = {}) => ({ ...E, TENSEI_CLOCK_OFFSET_MS: String(min * 60 * 1000), ...extra });
        const hookAt = (min, kind, input) => sh("tensei.mjs", ["hook", kind], at(A, min), JSON.stringify(input));
        const commits = () => forge.stats.commits;

        // 설정: 기본 1시간, 0 또는 15~1440 분만
        assert.match(await run(A, "config"), /자동 백업: 1시간마다 한 번/);
        for (const bad of ["5", "14", "1441", "abc", "1.5", "-1"]) await assert.rejects(run(A, "config", "--interval", bad), /0\(끄기\) 또는 15~1440/);
        await assert.rejects(run(A, "config", "--interval"), /--interval <분>/);
        assert.equal(JSON.parse(await run(A, "status")).interval, 60);
        ok("간격 설정: 기본 60분, 0 또는 15~1440 분만 받음");

        // 첫 턴은 바로 (아직 자동 백업을 한 적이 없음)
        const in1 = transcript(A, "s1", "첫 세션");
        const c0 = commits();
        assert.match(uploadNotice(await hookAt(0, "stop", in1)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
        assert.equal(commits() - c0, 1);

        // 간격 안의 턴: 세 세션 모두 올리지 않는다. 세션마다 처음 한 번만 다음 자동 백업 시각을 알린다. 네트워크도 쓰지 않는다.
        const in2 = transcript(A, "s2", "둘째 세션"), in3 = transcript(A, "s3", "셋째 세션");
        const c1 = commits(), r1 = forge.stats.requests;
        const hint = /^tensei: 자동 백업은 1시간마다 한 번, 이 PC의 바뀐 세션을 모아 올립니다 \(다음: [\d: -]+ 이후 첫 턴\)\. 지금 올리려면 \/tensei:upload/;
        assert.match(uploadNotice(await hookAt(10, "stop", in2)), hint);
        say(in2, "둘째 세션 다음 턴");
        assert.equal(await hookAt(12, "stop", in2), "", "같은 세션에 다음 백업 시각을 또 알림");
        assert.match(uploadNotice(await hookAt(20, "stop", in3)), hint);
        say(in1, "첫 세션 다음 턴");
        assert.match(uploadNotice(await hookAt(30, "stop", in1)), hint);
        assert.equal(commits(), c1, "간격 안에 커밋함");
        assert.equal(forge.stats.requests, r1, "간격 안의 턴에 네트워크를 씀");
        const st = JSON.parse(await sh("tensei.mjs", ["status"], at(A, 40)));
        assert.equal(st.pendingSessions, 3);
        assert.match(st.autoBackup, /1시간마다 한 번.*다음 자동 백업: /);
        assert.ok(Math.abs(Date.parse(st.nextAutoBackupAt) - (Date.now() + 60 * 60 * 1000)) < 5 * 60 * 1000, "다음 자동 백업 시각이 틀림");

        // 간격이 차면: 바뀐 세 세션을 커밋 하나로
        say(in2, "둘째 세션 셋째 턴");
        assert.match(uploadNotice(await hookAt(61, "stop", in2)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 \(.* · 메시지 3개\)$/);
        await workersIdle(A);
        assert.equal(commits() - c1, 1, "세 세션이 커밋 하나가 아님");
        const listed = await run(A, "list", "pcA");
        for (const re of [/s1 .*\(2개\)/, /s2 .*\(3개\)/, /s3 .*\(1개\)/]) assert.match(listed, re);
        ok("간격 안의 턴은 적어 두기만 (네트워크 없음, 세션마다 한 번 다음 시각 안내), 간격이 차면 바뀐 세션 모두를 커밋 하나로");

        // 간격 안에 세션을 여러 번 끝내도 (종료, /clear, /resume, claude -p) 바로 커밋하지 않는다.
        // 예약 프로세스 하나가 간격이 차는 시각에 남은 변경을 모두 커밋 하나로 올린다.
        const deferredLock = path.join(A.TENSEI_HOME, "locks", "deferred.lock");
        const poll = { TENSEI_DEFERRED_POLL_MS: "200" };
        const endAt = (min, input, reason) => sh("tensei.mjs", ["hook", "session-end"], at(A, min, poll), JSON.stringify({ ...input, hook_event_name: "SessionEnd", reason }));
        say(in1, "끝내기 전 마지막 턴");
        await hookAt(70, "stop", in1);
        const c2 = commits(), r2 = forge.stats.requests;
        assert.equal(await endAt(71, in1, "prompt_input_exit"), "");
        say(in2, "/clear 전 턴");
        assert.equal(await endAt(74, in2, "clear"), "");
        say(in3, "/resume 전 턴");
        assert.equal(await endAt(77, in3, "resume"), "");
        assert.equal(await endAt(80, in1, "other"), "");
        await new Promise((r) => setTimeout(r, 1000));
        assert.equal(commits(), c2, "간격 안의 세션 끝에 커밋함");
        assert.equal(forge.stats.requests, r2, "간격 안의 세션 끝에 네트워크를 씀");
        const holder = JSON.parse(fs.readFileSync(deferredLock, "utf8")).pid;
        const sched = JSON.parse(await sh("tensei.mjs", ["status"], at(A, 81)));
        assert.match(sched.autoBackup, /세션을 끝낸 뒤 남은 변경은 [\d: -]+ 에 올라갑니다/);
        // 간격이 차면 (예약 프로세스의 시계로 lastAutoAt 을 61분 전으로 돌린다) 세 세션을 커밋 하나로
        const schedPath = path.join(A.TENSEI_HOME, "schedule.json");
        const all = JSON.parse(fs.readFileSync(schedPath, "utf8"));
        for (const s of Object.values(all)) s.lastAutoAt = Date.now() + 71 * 60 * 1000 - 61 * 60 * 1000;
        fs.writeFileSync(schedPath, JSON.stringify(all));
        for (const until = Date.now() + 30000; fs.existsSync(deferredLock); ) {
          if (Date.now() > until) throw new Error("예약 프로세스가 끝나지 않음");
          await new Promise((r) => setTimeout(r, 100));
        }
        // 예약 프로세스는 잠금을 푼 뒤에 업로드를 시작한다. 느린 PC에서는 그 사이 아무것도 돌지 않는 것처럼 보이므로,
        // 잠금이 풀린 것만 보지 않고 커밋이 실제로 생길 때까지 기다린 뒤 일이 끝나기를 본다.
        await waitFor(() => commits() > c2, "예약한 세션 끝 업로드의 커밋");
        await workersIdle(A);
        assert.equal(commits() - c2, 1, "예약한 세션 끝 업로드가 커밋 하나가 아님");
        assert.match(await run(A, "list", "pcA"), /s1 .*\(3개\)/);
        assert.match(await run(A, "list", "pcA"), /s3 .*\(2개\)/);
        const upLog = fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8");
        assert.match(upLog, new RegExp(`\\[${holder}\\] 올림: 세션 3개 \\(커밋 1개, 파일 \\d+개`));
        // 업로드 기록에는 시작·커밋·푸시가 모두 남는다 (커밋 sha 와 브랜치)
        assert.match(upLog, new RegExp(`\\[${holder}\\] 올리기 시작: 세션 3개 → `));
        assert.match(upLog, new RegExp(`\\[${holder}\\] 커밋 [0-9a-f]{7}: 파일 \\d+개 쓰기, \\d+개 지우기`));
        assert.match(upLog, new RegExp(`\\[${holder}\\] 푸시: .* 의 main 브랜치를 [0-9a-f]{7} 로`));
        // 예약 업로드도 자동 백업이라, 그 뒤 간격 안의 턴은 올리지 않는다
        say(in1, "다시 이어서");
        await hookAt(100, "stop", in1);
        await workersIdle(A);
        assert.equal(commits() - c2, 1, "세션 끝 업로드가 자동 백업 간격에 들어가지 않음");
        ok("SessionEnd: 간격 안에 세션을 네 번 끝내도 커밋 없음 → 예약 프로세스 하나가 간격이 차면 세 세션을 커밋 하나로");

        // 직접 올리기는 간격과 상관없이 바로
        const c3 = commits();
        assert.match(await sh("tensei.mjs", ["upload", "s1"], at(A, 101)), /✓ s1: 저장소에 올렸습니다 \(.* · 메시지 4개 · 조각 1개\)/);
        assert.equal(commits() - c3, 1);
        ok("직접 올리기(tensei upload)는 간격과 상관없이 바로");

        // 세션 하나를 골라 올리면 그 세션만: 자동 백업을 기다리는 다른 세션은 함께 올리지 않는다 (대시보드의 세션 올리기 버튼)
        const noGap = at(A, 101, { TENSEI_MIN_COMMIT_GAP_MS: "0" });
        const pick4 = transcript(A, "p1", "넷째 세션"), pick5 = transcript(A, "p2", "다섯째 세션");
        await sh("tensei.mjs", ["hook", "stop"], noGap, JSON.stringify(pick4));
        await sh("tensei.mjs", ["hook", "stop"], noGap, JSON.stringify(pick5));
        assert.equal(JSON.parse(await sh("tensei.mjs", ["status"], noGap)).pendingSessions, 2);
        const c35 = commits();
        assert.match(await sh("tensei.mjs", ["upload", "p1"], noGap), /✓ p1: 저장소에 올렸습니다/);
        assert.equal(commits() - c35, 1);
        const picked = await run(A, "list", "pcA");
        assert.match(picked, /p1 /);
        assert.doesNotMatch(picked, /p2 /, "골라 올린 세션과 함께 기다리던 다른 세션까지 올림");
        assert.equal(JSON.parse(await sh("tensei.mjs", ["status"], noGap)).pendingSessions, 1, "기다리던 세션이 대기열에서 빠짐");
        ok("세션 하나를 골라 올리면 그 세션만 (자동 백업을 기다리는 다른 세션은 대기열에 남음)");

        // 1분 안전장치: 바로 이어 두 세션을 동시에 올려도 커밋 하나로 묶인다
        say(in2, "동시에 1");
        say(in3, "동시에 2");
        const gapEnv = at(A, 101, { TENSEI_MIN_COMMIT_GAP_MS: "4000" });
        const c4 = commits();
        const both = await Promise.all([shAll("tensei.mjs", ["upload", "s2"], gapEnv), shAll("tensei.mjs", ["upload", "s3"], gapEnv)]);
        assert.match(both[0].stdout, /✓ s2: (저장소에 올렸습니다|이미 올라가 있습니다)/);
        assert.match(both[1].stdout, /✓ s3: (저장소에 올렸습니다|이미 올라가 있습니다)/);
        assert.match(both[0].stderr + both[1].stderr, /커밋은 1분에 하나까지라 \d+초 기다렸다가/);
        assert.equal(commits() - c4, 1, "1분 안의 직접 올리기가 커밋 하나로 묶이지 않음");
        assert.match(await run(A, "list", "pcA"), /s3 .*\(3개\)/);
        ok("커밋은 저장소마다 1분에 하나까지: 그 사이 누른 직접 올리기는 함께 올라감");

        // /tensei:upload [제목] (MCP 도구 tensei_upload_session): 지금 대화를 바로 올리고 Stop 훅과 같은 한 줄을 돌려준다
        const mcpEnv = at(A, 102, { CLAUDE_PROJECT_DIR: cwdA });
        // /tensei:stop (MCP 도구 tensei_stop_dashboard): 이 세션에서 켠 대시보드가 없으면 끄지 않고 알려 준다
        const noDash = await mcpCall(mcpEnv, "tensei_stop_dashboard");
        assert.equal(noDash.isError, false, noDash.text);
        assert.equal(noDash.json.stopped, false);
        assert.ok(noDash.json.note);
        say(in1, "/tensei:upload 직전 턴");
        const c6 = commits();
        const upd = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "s1", title: "  로그인\n버그 수정  " });
        assert.equal(upd.isError, false, upd.text);
        assert.equal(upd.json.found, "session-id");
        assert.match(upd.json.message, /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 \(.+ · 메시지 5개 · 제목 '로그인 버그 수정'\)$/);
        assert.equal(commits() - c6, 1);
        assert.match(await run(A, "list", "pcA"), /s1 +\[pcA\] +로그인 버그 수정 +\(5개\)/);
        // 이미 알린 결과를 다음 턴의 Stop 훅이 또 알리지 않는다
        assert.equal(await hookAt(102, "stop", in1), "", "직접 올린 결과를 Stop 훅이 또 알림");
        // 바뀐 것이 없으면 커밋하지 않고 그렇다고 알린다
        const same = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "s1" });
        assert.match(same.json.message, /^✓ tensei: 지금까지의 대화는 이미 저장소에 올라가 있습니다 \(.+\)$/);
        assert.equal(commits() - c6, 1);
        // 세션 ID 를 못 받으면 (치환되지 않은 ${CLAUDE_SESSION_ID} 등) 이 프로젝트 폴더에서 가장 최근 대화를 올린다
        say(in3, "가장 최근 대화");
        const fb = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "${CLAUDE_SESSION_ID}" });
        assert.equal(fb.json.found, "latest-in-project");
        assert.equal(fb.json.sessionId, "s3");
        assert.match(fb.json.message, /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 \(.+ · 메시지 4개\) \(세션 ID 를 받지 못해 이 폴더에서 가장 최근 대화 s3 를 올렸습니다\)$/);
        assert.equal((await mcpCall({ ...mcpEnv, CLAUDE_PROJECT_DIR: "C:\\nowhere" }, "tensei_upload_session", {})).isError, true);
        // 형식이 맞는 세션 ID 인데 기록이 없으면 이 폴더의 다른 대화를 올리지 않는다 (제목도 붙이지 않는다)
        const cMiss = commits();
        const miss = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "nope", title: "엉뚱한 제목" });
        assert.equal(miss.isError, true);
        assert.match(miss.text, /세션 nope 를 찾지 못했습니다/);
        assert.equal(commits(), cMiss, "없는 세션 ID 로 다른 대화를 올림");
        assert.doesNotMatch(await run(A, "list", "pcA"), /엉뚱한 제목/);
        // 붙인 제목은 다음 백업에서도 그대로, CLI 로도 붙일 수 있다 (대화가 그대로여도 제목만 바꿔 커밋)
        say(in1, "제목 뒤의 턴");
        await run(at(A, 102), "upload", "--session", "s1");
        const c7 = commits();
        assert.match(await run(at(A, 102), "upload", "s2", "--title", "둘째 제목"), /✓ s2: 제목을 저장소에 반영했습니다 \(대화는 이미 올라가 있음\)\n  제목: 둘째 제목/);
        assert.equal(commits() - c7, 1, "제목만 바꿨는데 커밋하지 않음");
        const titled = await run(A, "list", "pcA");
        assert.match(titled, /s1 +\[pcA\] +로그인 버그 수정 +\(6개\)/);
        assert.match(titled, /s2 +\[pcA\] +둘째 제목 /);
        await assert.rejects(run(A, "upload", "--title", "제목만"), /제목은 세션 하나를 올릴 때만/);
        await assert.rejects(run(A, "upload", "s2", "--title"), /--title "<제목>"/);
        ok("/tensei:upload: 지금 대화를 바로 올리고 Stop 훅과 같은 한 줄 (제목, 다시 알리지 않음, 세션 ID 없으면 이 폴더의 가장 최근 대화)");

        // 간격이 찬 뒤에 세션을 끝내면 바로 올린다 (예약하지 않음)
        say(in1, "간격이 찬 뒤 끝내기");
        const c45 = commits();
        assert.equal(await endAt(200, in1, "prompt_input_exit"), "");
        await workersIdle(A, 30000, { started: true });
        assert.equal(commits() - c45, 1, "간격이 찬 뒤의 세션 끝에 바로 올리지 않음");
        assert.ok(!fs.existsSync(deferredLock), "간격이 찼는데 예약 프로세스를 띄움");
        ok("SessionEnd: 간격이 찼으면 바로 커밋 하나로");

        // 끄기: 훅은 올리지 않고 (세션 끝도), 직접 올리면 남은 변경을 모두 커밋 하나로
        assert.match(await run(A, "config", "--interval", "0"), /^✓ 자동 백업: 꺼짐/);
        const in4 = transcript(A, "s4", "넷째 세션");
        say(in1, "끈 뒤의 턴");
        const c5 = commits();
        assert.match(uploadNotice(await hookAt(500, "stop", in4)), /^tensei: 자동 백업이 꺼져 있습니다/);
        await hookAt(600, "stop", in1);
        await hookAt(700, "session-end", in4);
        await hookAt(800, "session-start", in4);
        await workersIdle(A);
        assert.equal(commits(), c5, "자동 백업을 껐는데 올림");
        const manual = await run(A, "upload");
        assert.match(manual, /✓ s4: 저장소에 올렸습니다/);
        assert.match(manual, /✓ s1: 저장소에 올렸습니다/);
        assert.equal(commits() - c5, 1);
        assert.match(await run(A, "upload"), /올릴 것이 없습니다/);
        assert.match(await run(A, "config", "--interval", "30"), /^✓ 자동 백업: 30분마다 한 번/);
        assert.equal(JSON.parse(await run(A, "status")).interval, 30);
        ok("간격 0 = 끄기: 훅·세션 끝은 올리지 않고, tensei upload 가 남은 변경을 커밋 하나로");

        // 대시보드: 간격 설정과 지금 올리기 (토큰 필요, 값 확인, 이 PC의 세션만)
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
          const call = async (method, p, body, token = t) => {
            const r = await fetch(origin + p, { method, headers: { "X-Tensei-Token": token, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
            return { status: r.status, body: /** @type {any} */ (await r.json()) };
          };
          const wrong = await call("POST", "/api/config", { interval: 120 }, "wrong");
          assert.equal(wrong.status, 403);
          assert.equal(wrong.body.code, "BAD_TOKEN");
          const bi = await call("POST", "/api/config", { interval: 7 });
          assert.deepEqual([bi.body.code, bi.body.params], ["INTERVAL_INVALID", { min: 15, max: 1440 }]);
          assert.equal((await call("POST", "/api/config", {})).body.code, "INTERVAL_REQUIRED");
          assert.equal((await call("POST", "/api/upload", {}, "wrong")).status, 403);
          for (const bad of [7, 2000, "x", null, 1.5]) assert.equal((await call("POST", "/api/config", { interval: bad })).status, 400, `간격 ${bad} 를 받음`);
          const cf = await call("POST", "/api/config", { interval: 120 });
          assert.equal(cf.body.interval, 120);
          assert.equal((await call("GET", "/api/status")).body.schedule.interval, 120);
          assert.equal((await call("POST", "/api/upload", { sessionId: "../s1" })).status, 400);
          const nt = await call("POST", "/api/upload", { sessionId: "nope" });
          assert.equal(nt.status, 400);
          assert.deepEqual([nt.body.code, nt.body.params], ["TRANSCRIPT_NOT_FOUND", { sessionId: "nope" }]);
          say(in4, "대시보드에서 올리기");
          const c6 = commits();
          const upd = await call("POST", "/api/upload", { sessionId: "s4" });
          assert.equal(upd.status, 200);
          assert.deepEqual(upd.body.results.map((r) => [r.sessionId, r.status, r.messages]), [["s4", "uploaded", 2]]);
          assert.equal(commits() - c6, 1);
          say(in4, "목록에 표시");
          assert.equal((await call("POST", "/api/config", { interval: 0 })).body.interval, 0);
          await hookAt(900, "stop", in4);
          assert.equal((await call("GET", "/api/sessions?machine=pcA")).body.find((s) => s.sessionId === "s4").pending, true);
          ok("대시보드: 간격 설정(토큰·값 확인)과 지금 올리기 (이 PC의 세션만), 안 올라간 세션 표시");

          // 끄기: 토큰이 있어야 하고, 답한 뒤 서버가 닫혀 포트가 비며 `tensei ui` 프로세스도 끝난다
          assert.equal((await call("POST", "/api/shutdown", {}, "wrong")).status, 403, "토큰 없이 대시보드를 끔");
          const exited = new Promise((resolve) => ui.once("exit", (code) => resolve(code)));
          const sd = await call("POST", "/api/shutdown", {});
          assert.deepEqual([sd.status, sd.body], [200, { stopped: true }]);
          assert.equal(await Promise.race([exited, new Promise((r) => setTimeout(() => r("timeout"), 5000))]), 0, "끄기 뒤 tensei ui 가 끝나지 않음");
          await assert.rejects(fetch(origin + "/ping"), "끄기 뒤에도 포트가 열려 있음");
          ok("대시보드 끄기: 토큰 확인, 포트를 비우고 tensei ui 종료");
        } finally {
          ui.kill();
        }
        await workersIdle(A);
      } finally {
        cleanup(T);
      }
    });
  }
});
