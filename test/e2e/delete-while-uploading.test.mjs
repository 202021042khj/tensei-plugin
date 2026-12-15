import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  useForge, ok, root, line, cwdA, cwdB, sh, shAll, makeEnv, later, cleanup, waitFor, workersIdle, uploadNotice, decodeCode, codeLine,
  storeAccess, twoPcs, transcript, say, sealLegacy, openSealed, holdUploads, held,
} from "../helpers/e2e.mjs";

const forge = await useForge();

// 올리는 중에 지우기: 반쯤 되살아난 세션이 남지 않는다 (다른 PC에서 지우면 커밋 직전에 알아보고, 이 PC에서 지우면 업로드가 끝나기를 기다린다).
describe("올리는 중에 지우기", () => {
  for (const backend of ["github", "gitlab"]) {
    test(`[${backend}] 올리는 중에 지우기: 반쯤 되살아난 세션이 남지 않음`, async () => {
      forge.repos.clear();
      const { T, A, B, run, raw } = await twoPcs(backend, `delrace-${backend}`);
      try {
        console.log(`\n[${backend}, 올리는 중에 지우기]`);
        const E = backend === "gitlab" ? { ...A, TENSEI_BATCH_BYTES: "1" } : A;
        const under = (p) => [...raw.files().keys()].filter((k) => k.startsWith(p));
        const uploads = path.join(A.TENSEI_HOME, "uploads");
        const running = () => fs.existsSync(uploads) && fs.readdirSync(uploads).some((f) => f.endsWith(".json") && JSON.parse(fs.readFileSync(path.join(uploads, f), "utf8")).running?.pid);
        const big = transcript(A, "big", "큰 세션");
        say(big, crypto.randomBytes(300 * 1024).toString("base64"));
        await run(E, "upload", "big");

        const workerLock = path.join(A.TENSEI_HOME, "locks", "worker.lock");
        const uploadsLogged = () => (fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8").match(/올림: /g) ?? []).length;

        // 1. 다른 PC에서 지운다 (A 는 그 사이 이어지는 내용을 올리는 중). 조각 요청을 늦게 답해 업로드가 지우기보다 오래 걸리게 한다.
        say(big, crypto.randomBytes((backend === "github" ? 3000 : 1500) * 1024).toString("base64"));
        let release = holdUploads();
        const bgEnv = later(E);
        await sh("tensei.mjs", ["hook", "stop"], { ...bgEnv, TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
        await waitFor(running, "업로드 시작");
        await waitFor(held, "조각 올리기 시작");
        await run(B, "delete", "session", "big", "--machine", "pcA", "--yes");
        assert.ok(fs.existsSync(workerLock), "업로드가 지우기보다 먼저 끝남 (올리는 중에 지우는 경우를 확인하지 못함)");
        release();
        await workersIdle(A, 60000, { started: true });
        assert.deepEqual(under("machines/pcA/sessions/big"), [], "올리던 조각이 지운 세션 폴더에 남음");
        assert.ok(!(await run(B, "list", "pcA").catch((e) => e.message)).includes("big"), "지운 세션이 되살아남");
        assert.ok(!raw.files().has("batons/big.json.enc"));
        assert.match(uploadNotice(await sh("tensei.mjs", ["hook", "stop"], bgEnv, JSON.stringify(big))), /다른 곳에서 삭제되어/);
        ok("올리는 중에 다른 PC가 지우면: 커밋 직전에 알아보고 되살리지 않음 (올려 둔 조각도 치움)");

        // 2. 이 PC에서 지운다: 올리는 중인 업로드가 끝나기를 기다렸다가 지운다
        await run(E, "upload", "big"); // 되살림
        say(big, crypto.randomBytes(900 * 1024).toString("base64"));
        forge.limits.delayMs = 400;
        const bg2 = later(E);
        await sh("tensei.mjs", ["hook", "stop"], { ...bg2, TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
        await waitFor(running, "업로드 시작");
        const logged = uploadsLogged();
        await run(E, "delete", "session", "big", "--yes");
        forge.limits.delayMs = 0;
        assert.equal(uploadsLogged(), logged + 1, "지우기가 올리는 중인 업로드를 기다리지 않음");
        await workersIdle(A);
        assert.deepEqual(under("machines/pcA/sessions/big"), []);
        assert.ok(!(await run(B, "list", "pcA").catch((e) => e.message)).includes("big"));
        ok("이 PC에서 지우면 올리는 중인 업로드가 끝난 뒤에 지움");

        // 키를 바꿔도 삭제 기록이 새 위치로 옮겨져, 지운 세션이 되살아나지 않는다
        const rk = await run(A, "rekey", "--yes");
        const newRoot = JSON.parse(raw.files().get("tensei-key.json")).root;
        assert.ok(raw.files().has(`${newRoot}/deleted.json.enc`) && !raw.files().has("deleted.json.enc"), "삭제 기록이 새 위치로 옮겨지지 않음");
        assert.ok(JSON.parse(openSealed(decodeCode(codeLine(rk)).key, raw.files().get(`${newRoot}/deleted.json.enc`)).toString("utf8")).sessions.pcA.big, "옮긴 삭제 기록에 지운 세션이 없음");
        await sh("tensei.mjs", ["join", "--machine", "pcB"], { ...B, TENSEI_CONNECT: codeLine(rk) });
        say(big, "키를 바꾼 뒤");
        assert.match(uploadNotice(await sh("tensei.mjs", ["hook", "stop"], later(E), JSON.stringify(big))), /다른 곳에서 삭제되어/);
        await workersIdle(A);
        assert.ok(!(await run(B, "list", "pcA").catch((e) => e.message)).includes("big"));
        ok("키를 바꿔도 삭제 기록은 새 위치로 옮겨져 지운 세션이 되살아나지 않음");

        // 3. 올리는 중에 다른 PC가 이 PC(pcA)를 지운다: 올리던 조각을 더 쓰지 않고 이미 쓴 것도 치워, 컴퓨터 목록에 다시 나타나지 않는다
        const m1 = transcript(A, "m1", "PC 지우기 경주");
        await run(E, "upload", "m1");
        say(m1, crypto.randomBytes((backend === "github" ? 3000 : 1500) * 1024).toString("base64"));
        release = holdUploads();
        const bg3 = later(E);
        await sh("tensei.mjs", ["hook", "stop"], { ...bg3, TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(m1));
        await waitFor(running, "업로드 시작");
        await waitFor(held, "조각 올리기 시작");
        await run(B, "delete", "machine", "pcA", "--yes");
        assert.ok(fs.existsSync(workerLock), "업로드가 지우기보다 먼저 끝남 (올리는 중에 PC를 지우는 경우를 확인하지 못함)");
        release();
        await workersIdle(A, 60000, { started: true });
        const root2 = JSON.parse(raw.files().get("tensei-key.json")).root;
        assert.deepEqual(under(`${root2}/machines/pcA`), [], "지운 PC 아래에 올리던 조각이 남음");
        assert.ok(!raw.files().has(`${root2}/batons/m1.json.enc`), "지운 PC의 바통이 남음");
        assert.ok(!(await run(B, "machines")).includes('"pcA"'), "지운 PC가 컴퓨터 목록에 다시 보임");
        assert.equal(JSON.parse(await run(A, "status")).machineDeleted, true);
        assert.match(await run(A, "upload", "m1"), /이 PC의 기록이 저장소에서 삭제되었습니다/);
        assert.deepEqual(under(`${root2}/machines/pcA`), []);
        ok("올리는 중에 다른 PC가 이 PC를 지우면: 더 쓰지 않고 이미 쓴 조각도 치워 컴퓨터 목록에 다시 나타나지 않음");
      } finally {
        forge.limits.delayMs = 0;
        forge.limits.gate = null;
        cleanup(T);
      }
    });
  }
});
