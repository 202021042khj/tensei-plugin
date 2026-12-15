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

// 저장소에서 세션·PC 지우기: 커밋 하나, 삭제 기록(암호문)으로 자동 백업이 되살리지 않음, 직접 올리면 되살아남, 대화 기록 파일은 그대로.
describe("지우기", () => {
  for (const backend of ["folder", "github", "gitlab"]) {
    test(`[${backend}] 세션·PC 지우기: 커밋 하나, 삭제 기록으로 자동 백업이 되살리지 않음, 직접 올리면 되살아남`, async () => {
      forge.repos.clear();
      const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-delete-${backend}-`));
      try {
        const store = path.join(T, "shared");
        const A = makeEnv(T, "A"), B = makeEnv(T, "B");
        const run = (E, ...args) => sh("tensei.mjs", args, E);
        const hook = (E, input) => sh("tensei.mjs", ["hook", "stop"], later(E), JSON.stringify(input));
        const raw = storeAccess(backend, store);
        const storeArgs = backend === "folder" ? ["--store", store] : [];
        console.log(`\n[${backend}, 지우기]`);
        await run(A, "init", "--machine", "pcA", ...(backend === "folder" ? ["--backend", "folder", ...storeArgs] : ["--backend", backend, "--repo", "tensei-sessions"]));
        const code = codeLine(await run(A, "link"));
        const key = decodeCode(code).key;
        await sh("tensei.mjs", ["join", "--machine", "pcB", ...storeArgs], { ...B, TENSEI_CONNECT: code });
        const commits = () => forge.stats.commits;
        const keys = () => [...raw.files().keys()];
        const under = (p) => keys().filter((k) => k.startsWith(p));
        const tomb = () => JSON.parse(openSealed(key, raw.files().get("deleted.json.enc")).toString("utf8"));

        const d1 = transcript(A, "d1", "지우기 테스트 하나");
        const d2 = transcript(A, "d2", "지우기 테스트 둘");
        const keep = transcript(A, "k1", "남길 세션");
        const b1 = transcript(B, "b1", "B 의 세션");
        for (const id of ["d1", "d2", "k1"]) await run(A, "upload", id);
        await run(B, "upload", "b1");
        // 0.1 이 남긴 듯한 찌꺼기: 끊긴 조각·예전 형식 조각 (세션 폴더째 지워져야 한다)
        raw.write("machines/pcA/sessions/d1/0007.br.enc", Buffer.from("partial"));
        raw.write("machines/pcA/sessions/d1/0000.part.enc", Buffer.from("legacy part"));
        assert.ok(raw.files().has("batons/d1.json.enc") && raw.files().has("batons/d1.json"), "바통(암호문·자리표시)이 없음");

        // 고르기: 비슷한 제목은 지우지 않고 후보를 보여 준다. 없는 세션·확인 없는 실행도 거부.
        await assert.rejects(run(B, "delete", "session", "지우기 테스트", "--yes"), /** @param {any} e */ (e) => /2개라 지우지 않았습니다/.test(e.message) && /d1/.test(e.message) && /d2/.test(e.message));
        await assert.rejects(run(B, "delete", "session", "없는세션", "--yes"), /맞는 세션이 저장소에 없습니다/);
        await assert.rejects(run(B, "delete", "session", "d1"), /--yes/);
        await assert.rejects(run(B, "delete", "session", "d1", "--machine", "pcZ", "--yes"), /'pcZ' 라는 컴퓨터가 저장소에 없습니다/);
        assert.ok(under("machines/pcA/sessions/d1/").length >= 3);

        // 다른 PC(B)에서 A 의 세션 d1 을 지운다: 조각·찌꺼기·인덱스 항목·바통 둘 다, 커밋 하나
        const c0 = commits();
        const out = await run(B, "delete", "session", "지우기 테스트 하나", "--yes");
        assert.match(out, /대화 기록 파일\(~\/\.claude\/projects\)은 지우지 않습니다/);
        assert.match(out, /Git 이력/);
        assert.match(out, /✓ 지웠습니다: pcA \/ d1 \(파일 \d+개, 바통 포함\)/);
        if (backend !== "folder") assert.equal(commits() - c0, 1, "지우기가 커밋 하나가 아님");
        assert.deepEqual(under("machines/pcA/sessions/d1"), []);
        if (backend === "folder") assert.ok(!fs.existsSync(path.join(store, "machines", "pcA", "sessions", "d1")), "빈 세션 폴더가 남음");
        assert.ok(!raw.files().has("batons/d1.json.enc") && !raw.files().has("batons/d1.json"), "바통이 남음");
        assert.ok(!(await run(B, "list", "pcA")).includes("d1"));
        assert.ok(fs.existsSync(d1.transcript_path), "대화 기록 파일이 지워짐");
        // 다른 세션은 그대로 읽힌다
        const got = JSON.parse(await run(B, "pull", "pcA", "k1", "--cwd", cwdB));
        assert.match(fs.readFileSync(got.transcript, "utf8"), /남길 세션/);
        // 삭제 기록: 암호문만 (PC 이름·세션 ID 가 평문으로 없음)
        const dbuf = raw.files().get("deleted.json.enc");
        assert.ok(dbuf && !raw.files().has("deleted.json"));
        // 평문 JSON 이면 이름이 따옴표째 들어 있다. 따옴표 없이 "d1"(2바이트)만 찾으면 암호문 안에서 우연히 걸릴 수 있다 (수백 번에 한 번).
        assert.ok(!dbuf.includes(Buffer.from('"pcA"')) && !dbuf.includes(Buffer.from('"d1"')), "삭제 기록에 평문 이름");
        assert.ok(tomb().sessions.pcA.d1);
        ok("다른 PC의 세션 지우기: 조각·찌꺼기·인덱스·바통(암호문+자리표시)을 커밋 하나로, 나머지는 그대로, 삭제 기록은 암호문, 대화 기록 파일은 그대로");

        // 지운 세션·없는 세션의 바통은 가져오지 않는다 (바통을 새로 만들지 않고, 커밋도 없다)
        const cTake = commits();
        await assert.rejects(run(A, "take", "d1"), /어느 컴퓨터에도 세션 d1 가 없습니다/);
        await assert.rejects(run(B, "take", "zzz"), /어느 컴퓨터에도 세션 zzz 가 없습니다/);
        assert.ok(!raw.files().has("batons/d1.json.enc") && !raw.files().has("batons/zzz.json.enc") && !raw.files().has("batons/zzz.json"), "지운·없는 세션에 바통이 생김");
        if (backend !== "folder") assert.equal(commits() - cTake, 0);
        ok("지운 세션·없는 세션은 바통을 가져오지 않음");

        // A 의 자동 백업은 d1 을 다시 올리지 않고 한 번만 알린다
        say(d1, "지운 뒤의 턴");
        assert.equal(uploadNotice(await hook(A, d1)), "⚠ tensei: 이 세션은 다른 곳에서 삭제되어 자동 백업하지 않습니다 — 다시 올리려면 /tensei:upload (또는 `tensei upload <세션 ID>`, 대시보드의 '지금 올리기')");
        await workersIdle(A);
        say(d1, "또 다음 턴");
        assert.equal(await hook(A, d1), "", "지운 세션 알림을 또 함");
        await run(A, "upload"); // 쌓인 변경 모두 올리기에도 d1 은 빠진다
        await workersIdle(A);
        assert.deepEqual(under("machines/pcA/sessions/d1"), []);
        assert.ok(!raw.files().has("batons/d1.json.enc"), "자동 백업이 바통을 다시 만듦");
        assert.equal(JSON.parse(await run(A, "status")).pendingSessions, 0, "지운 세션이 올릴 세션으로 남음");
        ok("지운 세션은 자동 백업·쌓인 변경 올리기가 되살리지 않고, 알림은 한 번");

        // 직접 올리면 되살리고 삭제 기록에서 빠진다. 그 뒤로는 다시 자동 백업한다.
        const up = await run(A, "upload", "d1");
        assert.match(up, /지웠던 세션이라 처음부터 다시 올렸습니다/);
        assert.match(up, /✓ d1: 저장소에 올렸습니다/);
        assert.ok(!tomb().sessions.pcA?.d1, "되살렸는데 삭제 기록에 남음");
        assert.match(await run(B, "list", "pcA"), /d1 +\[pcA\] +지우기 테스트 하나 +\(3개\)/);
        say(d1, "되살린 뒤의 턴");
        assert.match(uploadNotice(await hook(A, d1)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
        ok("직접 올리기(tensei upload <ID>)는 지운 세션을 처음부터 다시 올리고 삭제 기록에서 뺌");

        // 이 PC의 세션을 이 PC에서 지우면 이 PC의 올리기 상태도 치운다
        say(d2, "대기열에 남을 턴");
        await run(A, "config", "--interval", "0");
        await hook(A, d2); // 자동 백업이 꺼져 있어 대기열에만 남는다
        assert.equal(JSON.parse(await run(A, "status")).pendingSessions, 1);
        await run(A, "delete", "session", "d2", "--yes");
        assert.ok(!fs.readdirSync(path.join(A.TENSEI_HOME, "queue")).some((f) => f.startsWith("d2.json")), "대기열에 남음");
        assert.equal(JSON.parse(await run(A, "status")).pendingSessions, 0, "지운 세션이 올릴 세션으로 남음");
        assert.match(uploadNotice(await hook(A, d2)), /다른 곳에서 삭제되어/);
        await run(A, "config", "--interval", "60");
        ok("이 PC의 세션을 지우면 대기열·진행 상황도 치움");

        // 0.1 이 남긴 세션(압축 없는 .part, 평문 바통만)도 지운다
        raw.write("machines/pcOld/sessions/L1/0000.part.enc", sealLegacy(key, Buffer.from(line({ type: "user", message: { role: "user", content: "옛 세션" } }))));
        raw.write("machines/pcOld/index.json.enc", sealLegacy(key, Buffer.from(JSON.stringify({ sessions: { L1: { sessionId: "L1", machine: "pcOld", cwd: cwdA, title: "옛 세션", messages: 1, bytes: 10, parts: 1, updatedAt: new Date().toISOString() } } }))));
        raw.write("batons/L1.json", Buffer.from(JSON.stringify({ sessionId: "L1", holder: "pcOld", at: new Date().toISOString() })));
        await run(A, "delete", "session", "L1", "--yes");
        assert.deepEqual(under("machines/pcOld/sessions/"), []);
        assert.ok(!raw.files().has("batons/L1.json"), "0.1 평문 바통이 남음");
        ok("0.1 형식 세션(.part 조각, 평문 바통)도 지움");

        // B 가 A 의 세션을 이어받아 바통을 가진 뒤, A 에서 PC B 를 지운다: B 의 기록과 B 가 가진 바통 모두, 커밋 하나
        await run(B, "pull", "pcA", "k1", "--cwd", cwdB);
        assert.equal(JSON.parse(openSealed(key, raw.files().get("batons/k1.json.enc")).toString("utf8")).holder, "pcB");
        await assert.rejects(run(A, "delete", "machine", "pcZ", "--yes"), /'pcZ' 라는 컴퓨터가 저장소에 없습니다. 저장소에 있는 컴퓨터: .*pcB/);
        await assert.rejects(run(A, "delete", "machine", "pcB"), /--yes/);
        const c1 = commits();
        const dm = await run(A, "delete", "machine", "pcB", "--yes");
        assert.match(dm, /✓ 'pcB' 의 기록을 지웠습니다 \(파일 \d+개, 바통 2개\)/);
        if (backend !== "folder") assert.equal(commits() - c1, 1, "PC 지우기가 커밋 하나가 아님");
        assert.deepEqual(under("machines/pcB"), []);
        assert.ok(!raw.files().has("batons/k1.json.enc"), "지운 PC의 바통이 남음");
        assert.ok(tomb().machines.pcB);
        assert.ok(fs.existsSync(b1.transcript_path));
        // 지운 PC의 바통은 아무도 막지 않는다
        say(keep, "pcA 가 이어서");
        assert.match(uploadNotice(await hook(A, keep)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
        ok("PC 지우기: 그 PC의 기록과 가진 바통 모두 커밋 하나로, 없는 이름은 거부, 지운 PC의 바통은 아무도 막지 않음");

        // 지워진 PC(B)는 알아보고 다시 만들지 않는다 (자동 백업·직접 올리기·이어받기 모두)
        // 지우는 사이 B 가 모르고 올려 둔 듯한 것(조각, B 가 다시 쓴 바통)은 B 가 알아볼 때 커밋 하나로 치운다
        raw.write("machines/pcB/sessions/b1/0009.br.enc", Buffer.from("late chunk"));
        raw.write("batons/b1.json.enc", sealLegacy(key, Buffer.from(JSON.stringify({ sessionId: "b1", holder: "pcB", at: new Date().toISOString() }))));
        assert.ok((await run(A, "machines")).includes('"pcB"'), "남은 조각이 있으면 목록에 보여야 함 (확인 준비)");
        say(b1, "지워진 뒤의 턴");
        const gone = "⚠ tensei: 이 PC의 기록이 저장소에서 삭제되었습니다 — 다시 쓰려면 tensei join --machine pcB 으로 다시 연결하세요 (연결 코드는 `tensei link`). 그때까지 이 PC(pcB)는 저장소에 아무것도 올리지 않습니다.";
        assert.equal(uploadNotice(await hook(B, b1)), gone);
        await workersIdle(B);
        say(b1, "또");
        assert.equal(await hook(B, b1), "");
        assert.match(await run(B, "upload", "b1"), /이 PC의 기록이 저장소에서 삭제되었습니다/);
        await assert.rejects(run(B, "pull", "pcA", "k1", "--cwd", cwdB), /이 PC의 기록이 저장소에서 삭제되었습니다/);
        await workersIdle(B);
        assert.deepEqual(under("machines/pcB"), [], "지워진 PC가 남은 조각을 치우지 않음");
        assert.ok(!raw.files().has("batons/b1.json.enc"), "지워진 PC가 다시 쓴 바통이 남음");
        assert.ok(!(await run(A, "machines")).includes('"pcB"'), "지운 PC가 컴퓨터 목록에 다시 보임");
        assert.equal(JSON.parse(await run(B, "status")).machineDeleted, true);
        // 다시 연결하면 삭제 기록에서 빠지고 처음부터 다시 올린다
        const rj = await sh("tensei.mjs", ["join", "--machine", "pcB", ...storeArgs], { ...B, TENSEI_CONNECT: codeLine(await run(A, "link")) });
        assert.match(rj, /지웠던 PC 이름입니다/);
        assert.ok(!tomb().machines.pcB);
        say(b1, "다시 연결한 뒤");
        assert.match(uploadNotice(await hook(B, b1)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
        const again = JSON.parse(await run(A, "pull", "pcB", "b1", "--cwd", cwdA));
        assert.ok(fs.readFileSync(again.transcript).equals(fs.readFileSync(b1.transcript_path)), "다시 연결한 PC의 세션이 원본과 다름");
        ok("지워진 PC는 알아보고(알림 한 번) 남은 조각·바통을 치우고 아무것도 올리지 않으며, tensei join 으로 다시 연결하면 처음부터 다시 올림");

        // 대시보드: 토큰·형식·확인 값을 확인하고, 거부한 요청은 아무것도 바꾸지 않는다
        const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(40000 + Math.floor(Math.random() * 20000))], { env: A });
        try {
          const url = await new Promise((resolve, reject) => {
            let s = "";
            ui.stdout.on("data", (d) => { s += d; const m = s.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
            let err = ""; ui.stderr.on("data", (d) => { err += d; });
            ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + err)));
          });
          const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
          const call = async (p, body, token = t) => {
            const r = await fetch(origin + p, { method: "POST", headers: { "X-Tensei-Token": token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
            return { status: r.status, body: /** @type {any} */ (await r.json()) };
          };
          const before = raw.snapshot();
          assert.equal((await call("/api/delete-session", { machine: "pcB", sessionId: "b1", confirm: "b1" }, "wrong")).status, 403);
          assert.equal((await call("/api/delete-machine", { machine: "pcB", confirm: "pcB" }, "wrong")).status, 403);
          for (const bad of [
            { machine: "pcB", sessionId: "b1" },
            { machine: "pcB", sessionId: "b1", confirm: "b2" },
            { machine: "pcB", sessionId: "b1", confirm: true },
            { machine: "../pcB", sessionId: "b1", confirm: "b1" },
            { machine: "pcB", sessionId: "..", confirm: ".." },
            { machine: "pcB", sessionId: "a/b", confirm: "a/b" },
            { machine: "pcB", sessionId: "nope", confirm: "nope" },
            { machine: "pcZ", sessionId: "b1", confirm: "b1" },
          ]) assert.equal((await call("/api/delete-session", bad)).status, 400, `받으면 안 되는 요청: ${JSON.stringify(bad)}`);
          for (const bad of [{ machine: "pcB" }, { machine: "pcB", confirm: "pcb" }, { machine: "..", confirm: ".." }, { machine: "pc\\B", confirm: "pc\\B" }, { machine: "pcZ", confirm: "pcZ" }]) {
            assert.equal((await call("/api/delete-machine", bad)).status, 400, `받으면 안 되는 요청: ${JSON.stringify(bad)}`);
          }
          assert.equal((await call("/api/delete-session", { machine: "pcB", sessionId: "b1", confirm: "b2" })).body.code, "DELETE_NOT_CONFIRMED");
          assert.equal((await call("/api/delete-session", { machine: "pcB", sessionId: "nope", confirm: "nope" })).body.code, "SESSION_NOT_FOUND");
          assert.equal(raw.snapshot(), before, "거부한 지우기 요청이 저장소를 바꿈");
          const c2 = commits();
          const ds = await call("/api/delete-session", { machine: "pcB", sessionId: "b1", confirm: "b1" });
          assert.equal(ds.status, 200, JSON.stringify(ds.body));
          assert.equal(ds.body.thisMachine, false);
          // b1 은 위에서 A 가 이어받아 바통이 A 에 있다: 다른 PC가 이어가는 세션의 바통은 그대로 둔다
          assert.ok(ds.body.files > 0 && ds.body.batonRemoved === false && raw.files().has("batons/b1.json.enc"));
          assert.deepEqual(under("machines/pcB/sessions/b1"), []);
          const dmu = await call("/api/delete-machine", { machine: "pcB", confirm: "pcB" });
          assert.equal(dmu.status, 200, JSON.stringify(dmu.body));
          assert.deepEqual(under("machines/pcB"), []);
          if (backend !== "folder") assert.equal(commits() - c2, 2, "대시보드 지우기가 요청마다 커밋 하나가 아님");
        } finally {
          ui.kill();
        }
        ok("대시보드 지우기: 토큰·이름 형식(경로 탈출)·확인 값을 확인하고, 거부하면 아무것도 바꾸지 않음, 요청마다 커밋 하나");

        // 이 PC 자신도 지울 수 있다 (경고)
        const self = await shAll("tensei.mjs", ["delete", "machine", "pcA", "--yes"], A);
        assert.match(self.stderr, /이 PC 자신입니다/);
        assert.deepEqual(under("machines/pcA"), []);
        assert.equal(JSON.parse(await run(A, "status")).machineDeleted, true);
        ok("이 PC 지우기는 경고하고 지움");
        await workersIdle(A);
        await workersIdle(B);
      } finally {
        cleanup(T);
      }
    });
  }
});
