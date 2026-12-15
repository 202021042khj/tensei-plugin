// 큰 세션: 묶음 형식, 나눠 커밋, 처음 올리는 큰 세션 알림, 자동 백업에서 빼기, 저장소 크기, 이력 정리, 서버 일시 오류(502). GitHub·GitLab.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { useForge, root, cwdA, ok, sh, later, cleanup, workersIdle, uploadNotice, twoPcs, transcript, say } from "../helpers/e2e.mjs";

const forge = await useForge();

// 큰 세션: 묶음 형식(다 찬 조각 16개를 파일 하나로), 나눠 커밋, 처음 올리는 큰 세션 알림, 자동 백업에서 빼기,
// 저장소 크기, 이력 정리(GitHub), 서버 일시 오류(502) 다시 보내기
async function bigSessions(backend) {
  forge.repos.clear();
  const { T, A, B, run, raw } = await twoPcs(backend, `pack-${backend}`);
  try {
    console.log(`\n[${backend}, 큰 세션 묶음 · 나눠 커밋 · 자동 백업에서 빼기 · 크기 · 이력 정리]`);
    const CH = 256 * 1024;
    const E = { ...A, TENSEI_LARGE_BYTES: String(1024 * 1024), TENSEI_COMMIT_FILES: "3", ...(backend === "gitlab" ? { TENSEI_BATCH_BYTES: String(512 * 1024) } : {}) };
    const hook = (input) => sh("tensei.mjs", ["hook", "stop"], later(E), JSON.stringify(input));
    const files = (id) => [...raw.files().keys()].filter((k) => k.includes(`machines/pcA/sessions/${id}/`)).map((k) => k.split("/").pop()).sort();
    const singles = (from, to) => Array.from({ length: to - from }, (_, k) => `${String(from + k).padStart(4, "0")}.br.enc`);
    // 다른 PC(B)에서 복원해 원본과 견준다. 복원은 바통을 B로 가져가므로, A가 다시 가져온다 (그 뒤 A의 백업은 기록 전체를 다시 올린다).
    const pull = async (id) => {
      const got = JSON.parse(await run(B, "pull", "pcA", id, "--cwd", cwdA));
      await run(A, "take", id);
      return fs.readFileSync(got.transcript);
    };
    const log = () => fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8");

    // 1. 처음 올리는 큰 세션 (조각 22개쯤): 알림 한 번, 묶음 1개 + 끝부분 낱 조각, 나눠 커밋 (GitHub 은 파일 3개마다)
    const L1 = transcript(A, "L1", "큰 세션");
    say(L1, crypto.randomBytes(4 * 1024 * 1024).toString("base64"));
    const N = Math.ceil(fs.statSync(L1.transcript_path).size / CH);
    assert.ok(N > 16 && N < 32, `조각 ${N}개`);
    const c0 = forge.stats.commits;
    const first = uploadNotice(await hook(L1));
    assert.match(first, /^tensei: 이 세션\(\d+MB\)은 다음 백업에 기록 전체를 올려야 해서.*tensei exclude L1/);
    assert.match(first, /저장소에 올렸습니다/);
    await workersIdle(A);
    assert.deepEqual(files("L1"), [...singles(16, N), "p0000.br.enc"]);
    assert.ok(forge.stats.commits - c0 >= 2, "파일이 많은데 커밋을 나누지 않음");
    assert.match(log(), /중간 커밋 [0-9a-f]{7}: 파일 \d+개 쓰기/);
    // 같은 세션의 다음 턴에는 알리지 않는다
    say(L1, "다음 턴");
    assert.doesNotMatch(uploadNotice(await hook(L1)), /기록 전체를 올려야/);
    await workersIdle(A);
    ok(`처음 올리는 큰 세션: 한 번 알림, 다 찬 조각 16개는 묶음 하나로 (조각 ${N}개 → 파일 ${files("L1").length}개), 파일이 많으면 커밋을 나눔`);

    // 2. 대화가 이어지면 끝부분 조각만 다시 보낸다 (묶음은 다시 보내지 않는다)
    const b0 = forge.stats.blobSizes.length, p0 = forge.stats.paths.length;
    say(L1, "묶음은 그대로");
    await hook(L1);
    await workersIdle(A);
    if (backend === "github") assert.ok(forge.stats.blobSizes.slice(b0).every((n) => n < 1024 * 1024), "묶음을 다시 보냄");
    else assert.ok(!forge.stats.paths.slice(p0).some((x) => /p0000/.test(x)), "묶음을 다시 보냄");
    // 두 번째 묶음이 차면: 묶음을 올리고 그 자리의 낱 조각 16개를 지운다
    say(L1, crypto.randomBytes(3 * 1024 * 1024).toString("base64"));
    const N2 = Math.ceil(fs.statSync(L1.transcript_path).size / CH);
    assert.ok(N2 > 32 && N2 < 48, `조각 ${N2}개`);
    await hook(L1);
    await workersIdle(A);
    assert.deepEqual(files("L1"), [...singles(32, N2), "p0000.br.enc", "p0001.br.enc"]);
    assert.ok((await pull("L1")).equals(fs.readFileSync(L1.transcript_path)), "묶음이 늘어난 뒤 복원한 대화가 원본과 다름");
    ok("이어진 대화는 끝부분 조각만, 묶음이 새로 차면 묶음을 올리고 그 자리의 낱 조각은 지움, 다른 PC의 복원은 원본과 같음");

    // 3. 자동 백업에서 빼기: 훅이 적지도 알리지도 않는다. 목록에 보이고, 직접 올리기는 된다. 다시 넣으면 대기열로.
    const L2 = transcript(A, "L2", "뺄 세션");
    say(L2, crypto.randomBytes(1024 * 1024).toString("base64"));
    assert.match(await run(E, "exclude"), /L2 .*MB {2}자동 백업함 · 다음 백업에 전체를 올림/);
    assert.match(await run(E, "exclude", "L2"), /✓ L2: 자동 백업에서 뺐습니다/);
    assert.match(await run(E, "exclude"), /L2 .*자동 백업에서 뺌/);
    const c3 = forge.stats.commits;
    assert.equal(await hook(L2), "", "뺀 세션을 훅이 알림");
    await workersIdle(A);
    assert.equal(forge.stats.commits, c3, "뺀 세션을 자동 백업이 올림");
    assert.deepEqual(files("L2"), []);
    assert.equal(JSON.parse(await run(E, "status")).pendingSessions, 0);
    assert.match(await run(E, "upload", "L2"), /✓ L2: 저장소에 올렸습니다/);
    assert.ok(files("L2").length > 0);
    say(L2, "뺀 뒤의 턴");
    assert.match(await run(E, "include", "L2"), /✓ L2: 다시 자동 백업합니다/);
    assert.equal(JSON.parse(await run(E, "status")).pendingSessions, 1, "다시 넣은 세션의 남은 변경이 대기열에 없음");
    await assert.rejects(run(E, "include"), /세션 ID 를 적어 주세요/);
    ok("자동 백업에서 빼기: 훅·자동 백업은 건너뜀, 직접 올리기는 됨, 다시 넣으면 남은 변경을 대기열에");

    // 4. 서버 일시 오류(502)는 다시 보내 이어 간다
    forge.limits.flaky = { match: backend === "github" ? /git\/trees$/ : /repository\/commits$/, times: 2 };
    forge.stats.flaky = 0;
    say(L1, "502 뒤에도");
    assert.match(await run(E, "upload", "L1"), /✓ L1: 저장소에 올렸습니다/);
    assert.equal(forge.stats.flaky, 2);
    forge.limits.flaky = null;
    ok("저장소의 일시 오류(502)는 잠깐 쉬었다가 다시 보내 그대로 올림");

    // 5. 저장소 크기와 이력 정리 (GitHub 만)
    assert.match(await run(E, "size"), /^.*\/me\/tensei-sessions: [\d.]+MB \(권장 \d+MB 이하\)/);
    if (backend === "github") {
      const before = Number((await run(E, "size")).match(/: ([\d.]+)MB/)[1]);
      assert.match(await run(E, "compact"), /하려면: tensei compact --yes/);
      const snap = raw.snapshot();
      assert.match(await run(E, "compact", "--yes"), /✓ 이력을 커밋 하나로 정리했습니다 \([0-9a-f]{7} → [0-9a-f]{7}\)/);
      assert.equal(raw.snapshot(), snap, "이력 정리가 파일을 바꿈");
      const after = Number((await run(E, "size")).match(/: ([\d.]+)MB/)[1]);
      assert.ok(after < before, `이력 정리 뒤에도 크기가 그대로 (${before} → ${after})`);
      assert.match(await run(E, "compact", "--yes"), /이미 커밋 하나뿐이라/);
      assert.match(log(), /이력 정리: .* 의 이력을 커밋 하나로/);
      // 정리한 뒤에도 다른 PC가 읽고, 이 PC는 이어서 올린다
      assert.ok((await pull("L1")).equals(fs.readFileSync(L1.transcript_path)));
      say(L1, "정리 뒤의 턴");
      assert.match(await run(E, "upload", "L1"), /✓ L1: 저장소에 올렸습니다/);
      assert.ok((await pull("L1")).equals(fs.readFileSync(L1.transcript_path)));
      ok(`저장소 크기 · 이력 정리: 파일은 그대로, 크기 ${before}MB → ${after}MB, 정리 뒤에도 읽기·올리기 됨`);
    } else {
      await assert.rejects(run(E, "compact", "--yes"), /이력 정리는 GitHub 저장소에서만/);
      ok("저장소 크기 (GitLab 통계), 이력 정리는 GitHub 만이라고 알림");
    }

    // 6. 대시보드 API: 큰 세션 목록·빼기, 저장소 크기, 이력 정리 확인, 올리기 결과의 커밋
    const { spawn } = await import("node:child_process");
    const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(40000 + Math.floor(Math.random() * 20000))], { env: E });
    try {
      const url = await new Promise((resolve, reject) => {
        let s = "";
        ui.stdout.on("data", (d) => { s += d; const m = s.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
        let err = ""; ui.stderr.on("data", (d) => { err += d; });
        ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + err)));
      });
      const origin = new URL(url).origin, tk = new URL(url).searchParams.get("t");
      const call = async (method, p, body) => {
        const r = await fetch(origin + p, { method, headers: { "X-Tensei-Token": tk, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
        return { status: r.status, body: /** @type {any} */ (await r.json()) };
      };
      const large = (await call("GET", "/api/large-sessions")).body;
      assert.ok(large.threshold > 0 && large.sessions.some((s) => s.sessionId === "L1" && !s.excluded) && large.sessions.some((s) => s.sessionId === "L2" && s.uploaded), JSON.stringify(large));
      assert.equal((await call("POST", "/api/exclude", { sessionId: "L1" })).body.code, "EXCLUDED_REQUIRED");
      assert.equal((await call("POST", "/api/exclude", { sessionId: "../L1", excluded: true })).status, 400);
      assert.deepEqual((await call("POST", "/api/exclude", { sessionId: "L1", excluded: true })).body, { sessionId: "L1", excluded: true });
      assert.equal((await call("GET", "/api/sessions?machine=pcA")).body.find((s) => s.sessionId === "L1").excluded, true);
      assert.equal((await call("POST", "/api/exclude", { sessionId: "L1", excluded: false })).body.excluded, false);
      const size = (await call("GET", "/api/store-size")).body;
      assert.ok(size.bytes > 0 && size.limit > size.warnAt && size.compactable === (backend === "github"), JSON.stringify(size));
      assert.equal((await call("POST", "/api/compact", {})).body.code, "CONFIRM_REQUIRED");
      if (backend === "gitlab") assert.equal((await call("POST", "/api/compact", { confirm: true })).body.code, "COMPACT_UNSUPPORTED");
      say(L1, "대시보드에서 올리기");
      const up = (await call("POST", "/api/upload", { sessionId: "L1" })).body;
      const mine = up.results?.find((x) => x.sessionId === "L1") ?? up;
      assert.ok(mine.commits?.length >= 1 && /^[0-9a-f]{7}$/.test(mine.commits.at(-1).sha) && mine.commits.at(-1).branch === "main", JSON.stringify(up));
      ok("대시보드 API: 큰 세션 목록·자동 백업에서 빼기, 저장소 크기, 이력 정리는 확인을 받고, 올리기 결과에 커밋(sha·브랜치)");
    } finally {
      ui.kill();
    }
  } finally {
    // 실패해도 다음 테스트가 502 를 받지 않게 되돌린다
    forge.limits.flaky = null;
    cleanup(T);
  }
}

describe("큰 세션", () => {
  for (const b of ["github", "gitlab"]) {
    test(`[${b}] 큰 세션 묶음 · 나눠 커밋 · 자동 백업에서 빼기 · 크기 · 이력 정리 · 502 다시 보내기`, () => bigSessions(b));
  }
});
