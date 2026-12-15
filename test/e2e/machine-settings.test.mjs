// PC마다의 백업 설정 (대시보드 GET/POST /api/machine-settings). 예전 test/e2e.mjs 의 machineSettings.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useForge, root, ok, cleanup, sh, workersIdle, uploadNotice, twoPcs, transcript, say, openSealed } from "../helpers/e2e.mjs";

const forge = await useForge();

// PC마다의 백업 설정 (대시보드 GET/POST /api/machine-settings, GET /api/machines 의 interval): pcB 의 대시보드에서 pcA 의 간격을 바꾸면
// 저장소에 암호화해 적히고(pending), pcA 는 다음 실행(업로드 프로세스, SessionStart 훅, tensei status)에 받아 쓴다.
// pcA 에서 직접 바꾸면 저장소에도 적히고, 더 새로운 쪽을 따른다. 설정 파일이 깨지거나 없어도 올리기는 그대로, 지운 PC의 설정은 만들지 않는다.
async function machineSettings(backend) {
  forge.repos.clear();
  const { T, A, B, run, raw, key } = await twoPcs(backend, `settings-${backend}`);
  try {
    console.log(`\n[${backend}, PC마다의 백업 설정]`);
    const commits = () => forge.stats.commits;
    const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], E, JSON.stringify(input));
    const cfgOf = (E) => JSON.parse(fs.readFileSync(path.join(E.TENSEI_HOME, "config.json"), "utf8"));
    const settingsA = "machines/pcA/settings.json.enc";
    const storedA = () => JSON.parse(openSealed(key, raw.files().get(settingsA)).toString("utf8"));
    const inA = transcript(A, "ms1", "pcA 의 세션");
    assert.match(await run(A, "upload", "ms1"), /✓ ms1: 저장소에 올렸습니다/);
    transcript(B, "ms2", "pcB 의 세션");
    assert.match(await run(B, "upload", "ms2"), /✓ ms2: 저장소에 올렸습니다/);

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
        assert.ok(!text.includes(key), `응답에 키가 들어감: ${pth}`);
        return { status: r.status, body: JSON.parse(text) };
      };
      const get = async (m) => (await call("GET", `/api/machine-settings?machine=${m}`)).body;
      const intervals = async () => Object.fromEntries((await call("GET", "/api/machines")).body.map((m) => [m.machine, m.interval]));

      // 아무도 정하지 않았으면: 다른 PC는 모름(null), 이 PC는 이 PC의 설정
      assert.deepEqual(await intervals(), { pcA: null, pcB: 60 });
      // 운영체제·홈 폴더: 업로드 커밋에 실어 그 PC의 인덱스(암호문)에 적히고, GET /api/machines·/api/status 에 나온다
      const devs = Object.fromEntries((await call("GET", "/api/machines")).body.map((m) => [m.machine, [m.platform, m.home]]));
      assert.deepEqual(devs, { pcA: [process.platform, os.homedir()], pcB: [process.platform, os.homedir()] }, "PC의 운영체제·홈 폴더가 목록에 없음");
      const idxA = JSON.parse(openSealed(key, raw.files().get("machines/pcA/index.json.enc")).toString("utf8"));
      assert.deepEqual(idxA.device, { platform: process.platform, home: os.homedir() });
      assert.ok(!raw.files().get("machines/pcA/index.json.enc").includes(Buffer.from(os.homedir())), "홈 폴더가 평문으로 적힘");
      const st = (await call("GET", "/api/status")).body;
      assert.equal(st.platform, process.platform);
      assert.equal(st.home, os.homedir());
      const cd = commits();
      assert.match(await run(A, "upload", "ms1"), /ms1/);
      assert.equal(commits(), cd, "바뀐 것이 없는데 운영체제·홈 폴더 때문에 커밋함");
      ok("운영체제·홈 폴더: 업로드 커밋에 실어 암호문 인덱스에, /api/machines·/api/status 에 platform·home, 따로 커밋하지 않음");
      assert.deepEqual(await get("pcA"), { machine: "pcA", interval: null, pending: false, updatedAt: null });
      assert.deepEqual(await get("pcB"), { machine: "pcB", interval: 60, pending: false, updatedAt: null });
      assert.ok(!raw.files().has(settingsA) && !raw.files().has("machines/pcB/settings.json.enc"), "정한 적 없는 설정을 저장소에 적음");

      // 실패: 대시보드 토큰, 이름, 간격, 없는 PC. 커밋하지 않는다
      const c0 = commits();
      assert.equal((await call("POST", "/api/machine-settings", { machine: "pcA", interval: 120 }, "wrong")).status, 403);
      assert.equal((await call("GET", "/api/machine-settings?machine=pcA", undefined, "wrong")).status, 403);
      const fails = [
        ["GET", "/api/machine-settings?machine=..%2Fx", undefined, "MACHINE_NAME_INVALID"],
        ["GET", "/api/machine-settings", undefined, "MACHINE_NAME_INVALID"],
        ["GET", "/api/machine-settings?machine=pcZ", undefined, "MACHINE_NOT_FOUND"],
        ["POST", "/api/machine-settings", { interval: 60 }, "MACHINE_NAME_INVALID"],
        ["POST", "/api/machine-settings", { machine: "__proto__", interval: 60 }, "MACHINE_NAME_INVALID"],
        ["POST", "/api/machine-settings", { machine: "pcA" }, "INTERVAL_REQUIRED"],
        ["POST", "/api/machine-settings", { machine: "pcA", interval: null }, "INTERVAL_REQUIRED"],
        ["POST", "/api/machine-settings", { machine: "pcA", interval: 7 }, "INTERVAL_INVALID"],
        ["POST", "/api/machine-settings", { machine: "pcA", interval: "1.5" }, "INTERVAL_INVALID"],
        ["POST", "/api/machine-settings", { machine: "pcB", interval: 2000 }, "INTERVAL_INVALID"],
        ["POST", "/api/machine-settings", { machine: "pcZ", interval: 60 }, "MACHINE_NOT_FOUND"],
      ];
      for (const [method, pth, body, code] of fails) {
        const r = await call(method, pth, body);
        assert.equal(r.status, 400, `${code}: ${JSON.stringify(r.body)}`);
        assert.equal(r.body.code, code, `${method} ${pth} ${JSON.stringify(body)}: ${JSON.stringify(r.body)}`);
        assert.ok(r.body.error);
      }
      assert.deepEqual((await call("POST", "/api/machine-settings", { machine: "pcA", interval: 7 })).body.params, { min: 15, max: 1440 });
      assert.equal((await call("GET", "/api/machine-settings?machine=pcZ")).body.params.machine, "pcZ");
      assert.equal(commits(), c0, "거절한 요청이 커밋함");
      assert.equal(cfgOf(B).interval, undefined, "거절한 요청이 이 PC의 설정을 바꿈");
      ok("실패: 대시보드 토큰·이름·간격(POST /api/config 와 같은 확인)·없는 PC, 커밋도 설정 변경도 없음");

      // 다른 PC(pcA)의 간격: 저장소에 암호화해 커밋 하나로, pcA 가 받아 쓰기 전까지 pending. 같은 값이면 다시 커밋하지 않는다
      const set = await call("POST", "/api/machine-settings", { machine: "pcA", interval: 240 });
      assert.equal(set.status, 200, JSON.stringify(set.body));
      assert.deepEqual(Object.keys(set.body).sort(), ["interval", "machine", "pending", "updatedAt"]);
      assert.deepEqual([set.body.machine, set.body.interval, set.body.pending], ["pcA", 240, true]);
      assert.equal(commits() - c0, 1, "설정 하나가 커밋 하나가 아님");
      assert.ok(!raw.files().has("machines/pcA/settings.json"), "평문 설정이 있음");
      assert.deepEqual(storedA(), { v: 1, interval: 240, updatedAt: set.body.updatedAt, applied: null });
      assert.deepEqual((await call("POST", "/api/machine-settings", { machine: "pcA", interval: "240" })).body, set.body);
      assert.equal(commits() - c0, 1, "같은 값인데 다시 커밋함");
      assert.deepEqual(await get("pcA"), set.body);
      assert.deepEqual(await intervals(), { pcA: 240, pcB: 60 });
      assert.equal(cfgOf(A).interval ?? 60, 60, "pcA 가 실행하기 전에 바뀜");
      ok("다른 PC의 간격: 암호화해 커밋 하나로 저장소에, 그 PC가 받아 쓰기 전까지 pending (같은 값은 다시 커밋하지 않음)");

      // pcA 가 받아 쓴다: 업로드 프로세스 (훅이 띄운 자동 백업)
      say(inA, "다음 턴");
      assert.match(uploadNotice(await hook(A, "stop", inA)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
      await workersIdle(A);
      assert.equal(cfgOf(A).interval, 240, "업로드 프로세스가 받아 쓰지 않음");
      assert.equal(cfgOf(A).intervalAt, set.body.updatedAt);
      assert.deepEqual(await get("pcA"), { ...set.body, pending: false });
      assert.equal(storedA().applied, set.body.updatedAt);
      assert.match(fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8"), /저장소에 적힌 이 PC의 백업 설정을 받아 씀: 자동 백업 1시간마다 → 4시간마다/);
      // SessionStart 훅 (자동 백업 끄기도)
      const off = await call("POST", "/api/machine-settings", { machine: "pcA", interval: 0 });
      assert.deepEqual([off.body.interval, off.body.pending], [0, true]);
      assert.equal(await hook(A, "session-start", inA), "", "SessionStart 훅이 무언가 알림");
      assert.equal(cfgOf(A).interval, 0, "SessionStart 훅이 받아 쓰지 않음");
      assert.equal((await get("pcA")).pending, false);
      // tensei status
      await call("POST", "/api/machine-settings", { machine: "pcA", interval: 30 });
      assert.equal(JSON.parse(await run(A, "status")).interval, 30, "tensei status 가 받아 쓰지 않음");
      assert.equal((await get("pcA")).pending, false);
      ok("그 PC는 다음 실행에 받아 씀: 업로드 프로세스, SessionStart 훅(끄기 0 도), tensei status → pending 아님");

      // pcA 에서 직접 바꾸면 저장소에도 적는다. 받아 쓰기 전의 요청이 있어도 방금 직접 바꾼 값을 따른다
      assert.match(await run(A, "config", "--interval", "120"), /^✓ 자동 백업: 2시간마다 한 번/);
      assert.deepEqual(await get("pcA"), { machine: "pcA", interval: 120, pending: false, updatedAt: cfgOf(A).intervalAt });
      assert.equal((await call("POST", "/api/machine-settings", { machine: "pcA", interval: 45 })).body.pending, true);
      assert.match(await run(A, "config", "--interval", "90"), /^✓ 자동 백업: 90분마다 한 번/);
      assert.deepEqual([(await get("pcA")).interval, (await get("pcA")).pending], [90, false]);
      assert.equal(JSON.parse(await run(A, "status")).interval, 90, "직접 바꾼 값을 그 전의 요청이 덮어씀");
      assert.match(await run(A, "config"), /자동 백업: 90분마다 한 번/);
      ok("그 PC에서 직접 바꾸면(tensei config --interval) 저장소에도 적고, 그 전의 요청보다 방금 바꾼 값을 따름");

      // 이 PC(pcB): POST /api/config 와 같다 (이 PC의 설정 + 저장소). 다른 PC(pcA)에서도 보인다
      const mine = await call("POST", "/api/machine-settings", { machine: "pcB", interval: "180" });
      assert.equal(mine.status, 200, JSON.stringify(mine.body));
      assert.deepEqual(mine.body, { machine: "pcB", interval: 180, pending: false, updatedAt: cfgOf(B).intervalAt });
      assert.equal((await call("GET", "/api/config")).body.interval, 180);
      assert.equal((await call("GET", "/api/status")).body.schedule.interval, 180);
      assert.deepEqual(await get("pcB"), mine.body);
      assert.equal(JSON.parse(await run(A, "machines")).find((m) => m.machine === "pcB").interval, 180);
      assert.equal((await call("POST", "/api/config", { interval: 60 })).body.interval, 60);
      assert.equal(JSON.parse(await run(A, "machines")).find((m) => m.machine === "pcB").interval, 60, "POST /api/config 가 저장소에 적지 않음");
      ok("이 PC: POST /api/config 와 같은 효과 + 저장소에 적음 (다른 PC의 목록에도 보임)");

      // 깨진 설정 파일·없는 설정 파일: 올리기는 그대로, 목록에는 모름(null), 그 PC가 다음 실행에 자기 설정을 다시 적는다
      raw.write(settingsA, Buffer.from("TNS1 깨진 설정"));
      assert.deepEqual(await intervals(), { pcA: null, pcB: 60 });
      assert.deepEqual(await get("pcA"), { machine: "pcA", interval: null, pending: false, updatedAt: null });
      say(inA, "깨진 설정 뒤의 턴");
      assert.match(await run(A, "upload", "ms1"), /✓ ms1: 저장소에 올렸습니다/);
      assert.equal(cfgOf(A).interval, 90, "깨진 설정을 받아 씀");
      assert.equal((await get("pcA")).interval, 90, "그 PC가 자기 설정을 다시 적지 않음");
      raw.remove(settingsA);
      say(inA, "설정 없는 턴");
      assert.match(await run(A, "upload", "ms1"), /✓ ms1: 저장소에 올렸습니다/);
      assert.equal(await hook(A, "session-start", inA), "");
      assert.equal(cfgOf(A).interval, 90);
      ok("깨지거나 없는 설정 파일: 올리기·훅은 그대로, 목록에는 모름(null), 그 PC가 자기 설정을 다시 적음");

      // 지운 PC: 설정을 적지 않고 (목록에 되살아나지 않게), 그 PC도 자기 설정을 다시 만들지 않는다
      const del = await call("POST", "/api/delete-machine", { machine: "pcA", confirm: "pcA" });
      assert.equal(del.status, 200, JSON.stringify(del.body));
      const c1 = commits();
      assert.equal((await call("POST", "/api/machine-settings", { machine: "pcA", interval: 60 })).body.code, "MACHINE_NOT_FOUND");
      assert.equal((await call("GET", "/api/machine-settings?machine=pcA")).body.code, "MACHINE_NOT_FOUND");
      assert.match(await run(A, "config", "--interval", "15"), /^✓ 자동 백업: 15분마다 한 번/);
      await run(A, "status");
      assert.equal(await hook(A, "session-start", inA), "");
      assert.equal(commits(), c1, "지운 PC의 설정을 커밋함");
      assert.ok(![...raw.files().keys()].some((k) => k.startsWith("machines/pcA/")), "지운 PC의 기록이 다시 생김");
      assert.deepEqual(Object.keys(await intervals()), ["pcB"]);
      ok("지운 PC: 설정을 적지 않음 (MACHINE_NOT_FOUND), 그 PC가 직접 바꿔도 저장소에 되살아나지 않음");
    } finally {
      ui.kill();
    }
    assert.ok(!uiOut.includes(key), "대시보드 출력에 키가 찍힘");
  } finally {
    cleanup(T);
  }
}

// 저장소 종류마다 테스트 하나. 함수가 처음에 forge.repos.clear() 로 시작한다.
describe("PC마다의 백업 설정", () => {
  for (const b of ["github", "gitlab"]) test(`[${b}] 다른 PC의 간격은 저장소에 암호화해 적고 그 PC가 다음 실행에 받아 쓴다`, { timeout: 300000 }, () => machineSettings(b));
});
