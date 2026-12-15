// PC 이름 바꾸기 (POST /api/rename-machine). 예전 test/e2e.mjs 의 machineRename(backend) 를 옮겼다.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { useForge, makeEnv, ok, cleanup, root, sh, later, waitFor, workersIdle, uploadNotice, codeLine, holdUploads, held, twoPcs, transcript, say, assertStub, openSealed } from "../helpers/e2e.mjs";

const forge = await useForge(); // 프로세스마다 하나. 파일의 테스트가 모두 끝나면 닫힌다.

// PC 이름 바꾸기 (POST /api/rename-machine): 실패 경로, 다른 PC·이 PC, 커밋 하나, 조각은 다시 올리지 않고 옮김, 바통·삭제 기록·이름 기록(암호문),
// 그 PC는 다음 실행 때 새 이름으로 (예전 이름으로는 올리지 않음), 올리는 중에 이름을 바꿔도 새 이름 아래 온전히, 예전 이름으로 다시 연결.
async function machineRename(backend) {
  forge.repos.clear();
  const { T, A, B, run, raw, key } = await twoPcs(backend, "rename-" + backend);
  console.log("\n[" + backend + ", PC 이름 바꾸기]");
  const commits = () => forge.stats.commits;
  const under = (p) => [...raw.files().keys()].filter((k) => k.startsWith(p));
  const cfgOf = (E) => JSON.parse(fs.readFileSync(path.join(E.TENSEI_HOME, "config.json"), "utf8"));
  const sealed = (k) => JSON.parse(openSealed(key, raw.files().get(k)).toString("utf8"));

  // pcA: r1 (조각 여럿), r2 (pcB 가 이어받음), r3 (pcB 가 지움). pcB: b1
  const r1 = transcript(A, "r1", "pcA 의 큰 세션");
  say(r1, crypto.randomBytes(500 * 1024).toString("base64"));
  assert.match(await run(A, "upload", "r1"), /✓ r1: 저장소에 올렸습니다/);
  transcript(A, "r2", "pcA 의 세션 둘");
  assert.match(await run(A, "upload", "r2"), /✓ r2: 저장소에 올렸습니다/);
  transcript(A, "r3", "지울 세션");
  assert.match(await run(A, "upload", "r3"), /✓ r3: 저장소에 올렸습니다/);
  await run(B, "delete", "session", "r3", "--machine", "pcA", "--yes");
  await run(B, "pull", "pcA", "r2");
  const b1 = transcript(B, "b1", "pcB 의 세션");
  assert.match(await run(B, "upload", "b1"), /✓ b1: 저장소에 올렸습니다/);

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
      assert.ok(!text.includes(key), "응답에 키가 들어감: " + pth);
      return { status: r.status, body: JSON.parse(text) };
    };
    const rename = (machine, to) => call("POST", "/api/rename-machine", { machine, to });
    assert.equal((await call("POST", "/api/machine-settings", { machine: "pcA", interval: 240 })).status, 200);
    const pcAFiles = new Map([...raw.files()].filter(([k]) => k.startsWith("machines/pcA/")));
    assert.ok([...pcAFiles.keys()].filter((k) => k.includes("/sessions/r1/")).length >= 3, "조각이 여럿인 세션이 아님");

    // 실패: 대시보드 토큰, 이름 규칙, 없는 PC, 이미 있는 이름(대소문자만 달라도). 커밋도 저장소 변경도 없다
    const c0 = commits();
    const snap0 = raw.snapshot();
    assert.equal((await call("POST", "/api/rename-machine", { machine: "pcA", to: "pcC" }, "wrong")).status, 403);
    const fails = [
      [{}, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA" }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA", to: 5 }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA", to: "" }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA", to: "../x" }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA", to: "a b" }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcA", to: "x".repeat(129) }, "MACHINE_NAME_INVALID"],
      [{ machine: "__proto__", to: "pcC" }, "MACHINE_NAME_INVALID"],
      [{ machine: "pcZ", to: "pcC" }, "MACHINE_NOT_FOUND"],
      [{ machine: "pcA", to: "pcB" }, "MACHINE_EXISTS"],
      [{ machine: "pcA", to: "PCB" }, "MACHINE_EXISTS"],
      [{ machine: "pcB", to: "pca" }, "MACHINE_EXISTS"],
    ];
    for (const [body, code] of fails) {
      const r = await call("POST", "/api/rename-machine", body);
      assert.equal(r.status, 400, code + ": " + JSON.stringify(r.body));
      assert.equal(r.body.code, code, JSON.stringify(body) + ": " + JSON.stringify(r.body));
      assert.ok(r.body.error);
    }
    assert.deepEqual((await rename("pcA", "PCB")).body.params, { machine: "PCB", reason: "exists" });
    assert.deepEqual([...(await rename("pcZ", "pcC")).body.params.machines].sort(), ["pcA", "pcB"]);
    assert.equal(commits(), c0, "거절한 요청이 커밋함");
    assert.equal(raw.snapshot(), snap0, "거절한 요청이 저장소를 바꿈");
    ok("실패: 대시보드 토큰·이름 규칙·없는 PC(MACHINE_NOT_FOUND)·이미 있는 이름(대소문자만 달라도 MACHINE_EXISTS), 커밋 없음");

    // 다른 PC(pcA → pcC): 커밋 하나, 조각·설정은 내용 그대로 옮김 (다시 올리지 않음), 인덱스·바통·삭제 기록 고침, 이름 기록은 암호문
    const blobs0 = forge.stats.blobSizes.length, moves0 = forge.stats.moves, bytes0 = forge.stats.bytesWritten;
    const ren = await rename("pcA", "pcC");
    assert.equal(ren.status, 200, JSON.stringify(ren.body));
    assert.deepEqual(ren.body, { machine: "pcC", thisMachine: false });
    assert.equal(commits() - c0, 1, "이름 바꾸기가 커밋 하나가 아님");
    assert.deepEqual(under("machines/pcA/"), [], "예전 이름 아래에 남음");
    for (const [k, v] of pcAFiles) {
      const nk = k.replace("machines/pcA/", "machines/pcC/");
      assert.ok(raw.files().has(nk), nk + " 가 옮겨지지 않음");
      if (!k.endsWith("/index.json.enc")) assert.ok(raw.files().get(nk).equals(v), nk + " 내용이 바뀜");
    }
    if (backend === "github") assert.ok(forge.stats.blobSizes.slice(blobs0).every((n) => n < 64 * 1024), "조각을 다시 올림");
    if (backend === "gitlab") {
      assert.equal(forge.stats.moves - moves0, pcAFiles.size - 1, "옮기기(move)로 보내지 않음");
      assert.ok(forge.stats.bytesWritten - bytes0 < 64 * 1024, "조각을 다시 올림");
    }
    const idxC = sealed("machines/pcC/index.json.enc");
    assert.deepEqual(Object.keys(idxC.sessions).sort(), ["r1", "r2"]);
    assert.ok(Object.values(idxC.sessions).every((x) => x.machine === "pcC"), "인덱스의 PC 이름이 그대로");
    assert.deepEqual([sealed("batons/r2.json.enc").holder, sealed("batons/r2.json.enc").from], ["pcB", "pcC"]);
    assert.equal(sealed("batons/r1.json.enc").holder, "pcC");
    assertStub(raw.files().get("batons/r1.json"));
    assert.ok(sealed("deleted.json.enc").sessions.pcC.r3 && !sealed("deleted.json.enc").sessions.pcA, "삭제 기록이 새 이름으로 옮겨지지 않음");
    assert.equal(sealed("renamed.json.enc").machines.pcA.to, "pcC");
    assert.ok(!raw.files().has("renamed.json"), "평문 이름 기록이 있음");
    assert.ok(forge.stats.messages.every((m) => !/pc[A-Z]/.test(m)), "커밋 메시지에 컴퓨터 이름이 들어감");
    const ms = (await call("GET", "/api/machines")).body;
    assert.deepEqual(ms.map((m) => m.machine).sort(), ["pcB", "pcC"]);
    assert.equal(ms.find((m) => m.machine === "pcC").interval, 240, "백업 설정이 옮겨지지 않음");
    assert.deepEqual((await call("GET", "/api/sessions?machine=pcC")).body.map((x) => x.sessionId).sort(), ["r1", "r2"]);
    assert.equal(cfgOf(A).machine, "pcA", "그 PC가 실행하기 전에 바뀜");
    ok("다른 PC 이름 바꾸기: 커밋 하나, 조각·설정은 다시 올리지 않고 옮김, 인덱스·바통(holder, from)·삭제 기록 고침, 이름 기록은 암호문");

    // 그 PC(pcA)의 다음 실행: 새 이름을 받아 써서 그 아래로 (바뀐 조각만), 예전 이름으로는 올리지 않음, 옮긴 백업 설정도 받아 씀
    const blobs1 = forge.stats.blobSizes.length;
    say(r1, "이름이 바뀐 뒤의 턴");
    assert.match(uploadNotice(await sh("tensei.mjs", ["hook", "stop"], later(A), JSON.stringify(r1))), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
    await workersIdle(A);
    assert.equal(cfgOf(A).machine, "pcC", "그 PC가 새 이름을 받아 쓰지 않음");
    assert.equal(cfgOf(A).interval, 240, "옮긴 백업 설정을 받아 쓰지 않음");
    assert.deepEqual(under("machines/pcA/"), [], "예전 이름으로 올림");
    if (backend === "github") assert.ok(forge.stats.blobSizes.length - blobs1 <= 4, "바뀐 조각만 올리지 않음");
    assert.match(fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8"), /저장소에서 이 PC의 이름이 바뀜: pcA → pcC/);
    assert.equal(JSON.parse(await run(A, "status")).machine, "pcC");
    assert.match(await run(B, "list", "pcC"), /r1  \[pcC\]/);
    assert.equal(sealed("machines/pcC/index.json.enc").sessions.r1.bytes, fs.statSync(r1.transcript_path).size);
    ok("그 PC는 다음 실행 때 새 이름을 받아 씀: 새 이름 아래로 바뀐 조각만, 예전 이름으로는 올리지 않음, 훅 알림도 그대로");

    // 이 PC(pcB → pcD): 설정이 바로 바뀌고, 이 PC가 가진 바통도. 다음 백업은 새 이름 아래로 바뀐 조각만
    const mine = await rename("pcB", "pcD");
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.deepEqual(mine.body, { machine: "pcD", thisMachine: true });
    assert.equal(cfgOf(B).machine, "pcD");
    assert.equal((await call("GET", "/api/status")).body.machine, "pcD");
    assert.equal(sealed("batons/r2.json.enc").holder, "pcD");
    assert.equal(sealed("batons/b1.json.enc").holder, "pcD");
    assert.deepEqual((await call("GET", "/api/machines")).body.map((m) => [m.machine, m.isThisMachine]).sort(), [["pcC", false], ["pcD", true]]);
    say(b1, "이름을 바꾼 뒤");
    assert.match(await run(B, "upload", "b1"), /✓ b1: 저장소에 올렸습니다/);
    assert.deepEqual(under("machines/pcB/"), []);
    assert.ok(under("machines/pcD/sessions/b1/").length);
    // 다른 PC의 예전 이름(pcA)은 붙일 수 없다. 같은 PC를 되돌리는 것은 된다
    const taken = await rename("pcD", "pcA");
    assert.deepEqual([taken.body.code, taken.body.params?.reason], ["MACHINE_EXISTS", "renamed"]);
    assert.equal((await rename("pcD", "pcB")).status, 200);
    assert.equal(cfgOf(B).machine, "pcB");
    assert.equal((await rename("pcB", "pcD")).status, 200);
    assert.deepEqual(Object.fromEntries(Object.entries(sealed("renamed.json.enc").machines).map(([k, v]) => [k, v.to])), { pcA: "pcC", pcB: "pcD" });
    ok("이 PC 이름 바꾸기: 설정·바통 바로 바뀜, 다음 백업은 새 이름으로. 다른 PC의 예전 이름은 MACHINE_EXISTS(renamed), 되돌리기는 됨");

    // 올리는 중에 다른 PC가 이름을 바꾸면: 그 PC는 커밋 직전에 알아보고 새 이름 아래로 다시 올린다 (예전 이름 아래 닿은 조각도 치움)
    const E = backend === "gitlab" ? { ...A, TENSEI_BATCH_BYTES: "1" } : A;
    const uploads = path.join(A.TENSEI_HOME, "uploads");
    const running = () => fs.existsSync(uploads) && fs.readdirSync(uploads).some((f) => f.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(uploads, f), "utf8")).running?.pid);
    const workerLock = path.join(A.TENSEI_HOME, "locks", "worker.lock");
    // 옮긴 백업 설정(4시간)을 받아 썼으므로, 시계를 2시간씩 돌리는 훅이 자동 백업을 띄우게 1시간으로 되돌린다
    assert.match(await run(A, "config", "--interval", "60"), /^✓ 자동 백업: 1시간마다 한 번/);
    const big = transcript(A, "big", "올리는 중에 이름 바꾸기");
    say(big, crypto.randomBytes(300 * 1024).toString("base64"));
    assert.match(await run(E, "upload", "big"), /✓ big: 저장소에 올렸습니다/);
    say(big, crypto.randomBytes((backend === "github" ? 4000 : 1500) * 1024).toString("base64"));
    const release = holdUploads();
    try {
      await sh("tensei.mjs", ["hook", "stop"], { ...later(E), TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
      await waitFor(running, "업로드 시작");
      await waitFor(held, "조각 올리기 시작");
      const rr = await rename("pcC", "pcE");
      assert.equal(rr.status, 200, JSON.stringify(rr.body));
      assert.ok(fs.existsSync(workerLock), "업로드가 이름 바꾸기보다 먼저 끝남 (올리는 중에 바꾸는 경우를 확인하지 못함)");
      release();
      await workersIdle(A, 120000, { started: true });
    } finally {
      release();
    }
    assert.deepEqual(under("machines/pcC/"), [], "예전 이름 아래에 올리던 조각이 남음");
    assert.equal(cfgOf(A).machine, "pcE");
    assert.equal(sealed("machines/pcE/index.json.enc").sessions.big.bytes, fs.statSync(big.transcript_path).size, "새 이름 아래 세션이 마지막까지 올라가지 않음");
    const pulled = JSON.parse(await run(B, "pull", "pcE", "big"));
    assert.ok(fs.readFileSync(pulled.transcript).equals(fs.readFileSync(big.transcript_path)), "새 이름 아래 세션을 이어받은 내용이 다름");
    assert.deepEqual(Object.fromEntries(Object.entries(sealed("renamed.json.enc").machines).map(([k, v]) => [k, v.to])), { pcA: "pcE", pcB: "pcD", pcC: "pcE" });
    assert.deepEqual(JSON.parse(await run(A, "machines")).map((m) => m.machine).sort(), ["pcD", "pcE"]);
    ok("올리는 중에 이름을 바꾸면: 그 PC가 알아보고 새 이름 아래로 끝까지 (예전 이름 아래 조각 없음, 이어받은 내용 같음)");

    // 예전 이름으로 직접 다시 연결하면(새 PC) 그 이름의 기록을 빼고 그 이름으로 쓴다. 이름을 바꾼 PC(pcE)는 그대로
    const F = makeEnv(T, "F");
    await sh("tensei.mjs", ["join", "--machine", "pcA"], { ...F, TENSEI_CONNECT: codeLine(await run(A, "link")) });
    assert.ok(!("pcA" in sealed("renamed.json.enc").machines), "다시 연결한 이름의 기록이 남음");
    transcript(F, "f1", "새 PC 의 세션");
    assert.match(await run(F, "upload", "f1"), /✓ f1: 저장소에 올렸습니다/);
    assert.equal(cfgOf(F).machine, "pcA");
    assert.ok(under("machines/pcA/sessions/f1/").length);
    say(r1, "다시 연결 뒤");
    assert.match(await run(A, "upload", "r1"), /✓ r1: 저장소에 올렸습니다/);
    assert.equal(cfgOf(A).machine, "pcE");
    assert.deepEqual(under("machines/pcA/sessions/r1"), []);
    assert.equal(sealed("machines/pcE/index.json.enc").sessions.r1.bytes, fs.statSync(r1.transcript_path).size);
    ok("예전 이름으로 직접 다시 연결하면 그 이름의 기록을 빼고 그 이름으로 씀 (이름을 바꾼 PC는 그대로)");
  } finally {
    ui.kill();
  }
  assert.ok(!uiOut.includes(key), "대시보드 출력에 키가 찍힘");
  cleanup(T);
}

describe("PC 이름 바꾸기", () => {
  for (const b of ["github", "gitlab"]) {
    test(`[${b}] 실패 경로, 다른 PC·이 PC, 커밋 하나, 조각은 옮김, 올리는 중에 바꾸기, 예전 이름으로 다시 연결`, () => machineRename(b));
  }
});
