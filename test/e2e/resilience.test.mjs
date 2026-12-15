// 큰 세션: 끊긴 업로드 이어 올리기, 업로드 잠금, 느린 저장소에서도 훅은 바로 끝남, 예전·새 조각 형식 복원
// 예전 test/e2e.mjs 의 resilience(backend). 저장소마다 테스트 하나.
// 예전 한 번에 돌던 때는 같은 저장소의 throttle 뒤에 돌았지만, 쓰는 상태(저장소·PC·시계)는 모두 여기서 새로 만든다.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { useForge, line, cwdA, ok, sh, shAll, later, cleanup, waitFor, workersIdle, uploadNotice, twoPcs, transcript, say, sealLegacy } from "../helpers/e2e.mjs";

const forge = await useForge();

describe("큰 세션 (끊긴 업로드·잠금·느린 저장소·조각 형식)", () => {
  for (const backend of ["github", "gitlab"]) {
    test(`[${backend}] 끊긴 업로드 이어 올리기, 업로드 잠금, 느린 저장소, 예전·새 조각 복원, 올리는 사이 키 바뀜`, async () => {
      forge.repos.clear();
      const { T, A, B, run, raw, key } = await twoPcs(backend, `resume-${backend}`);
      try {
        console.log(`\n[${backend}, 큰 세션]`);
        // GitLab 은 묶음을 작게 해서 조각마다 커밋되게 한다 (중간에 끊긴 것을 흉내 내려고)
        const E = backend === "gitlab" ? { ...A, TENSEI_BATCH_BYTES: "1" } : A;
        const hook = (input, extra = {}) => sh("tensei.mjs", ["hook", "stop"], { ...later(E), ...extra }, JSON.stringify(input));

        // 압축이 거의 안 되는 큰 대화 (스크린숏 같은 base64): 조각 8개
        const big = transcript(A, "big", "큰 세션");
        say(big, crypto.randomBytes(1500 * 1024).toString("base64"));
        const N = Math.ceil(fs.statSync(big.transcript_path).size / (256 * 1024));
        assert.equal(N, 8);
        const chunkWrites = () => (backend === "github" ? forge.stats.blobSizes.filter((n) => n > 50 * 1024).length : forge.stats.paths.filter((p) => /sessions\/big\/\d+\.br\.enc$/.test(p)).length);

        // 1. 네 번째 조각에서 끊기면: 목록에는 안 보이고, 다음에는 남은 조각만 보낸다
        // 조각 요청에 늦게 답해, 하나가 실패한 순간에도 다른 조각이 아직 오가게 한다.
        // 그 조각들도 진행 상황에 적힌 뒤에 업로드가 끝나야 한다 (예전에는 기다리지 않아 가끔 개수가 어긋났다).
        forge.limits.fail = { match: backend === "github" ? /git\/blobs$/ : /repository\/commits$/, after: 3 };
        forge.limits.delayMs = 300;
        forge.limits.delayMatch = /git\/blobs$/;
        const w0 = chunkWrites();
        assert.match(uploadNotice(await hook(big)), /^tensei: 백업 실패 — .*500/);
        await workersIdle(A);
        forge.limits.delayMs = 0;
        const uploads = path.join(A.TENSEI_HOME, "uploads");
        const landed = Object.keys(JSON.parse(fs.readFileSync(path.join(uploads, fs.readdirSync(uploads).find((f) => f.endsWith(".json"))), "utf8")).landed);
        assert.ok(landed.length >= 3 && landed.length < N, `올라간 조각 ${landed.length}개`);
        const listed = await run(B, "list", "pcA").catch((e) => e.message);
        assert.ok(!listed.includes("big"), "다 올라가지 않은 세션이 목록에 보임");
        const w1 = chunkWrites();
        assert.equal(w1 - w0, landed.length, "저장소에 올라간 조각 수와 진행 상황에 적힌 조각 수가 다름");
        assert.match(await run(E, "upload", "big"), /✓ big: 저장소에 올렸습니다/);
        assert.equal(chunkWrites() - w1, N - landed.length, "끊긴 뒤 이미 올린 조각을 다시 보냄");
        const got = JSON.parse(await run(B, "pull", "pcA", "big", "--cwd", cwdA));
        assert.ok(fs.readFileSync(got.transcript).equals(fs.readFileSync(big.transcript_path)), "복원한 대화가 원본과 다름");
        assert.match(got.note, /^마지막 백업: (방금|\d+분 전) \(pcA\)\. 그 뒤의 대화는 아직 올라오지 않았을 수 있습니다\. .*pcA 에서 \/tensei:upload/);
        ok(`끊긴 업로드는 다음에 남은 조각만 (${landed.length}/${N}개는 다시 보내지 않음), 다 올라가기 전엔 목록에 없음, 복원은 원본과 같음 + 마지막 백업 시각 안내`);

        // 2. 업로드 프로세스는 하나만: 동시에 둘을 띄워도 조각은 한 번씩, 커밋 하나
        await run(A, "take", "big"); // 바통을 다시 가져오면 다음 백업에 기록 전체를 다시 올린다
        await run(A, "config", "--interval", "0");
        say(big, "잠금 확인");
        await hook(big);
        forge.limits.delayMs = 150;
        forge.limits.delayMatch = /git\/blobs$|repository\/commits$/;
        const w2 = chunkWrites(), c2 = forge.stats.commits;
        await Promise.all([run(E, "upload", "--worker"), run(E, "upload", "--worker")]);
        forge.limits.delayMs = 0;
        assert.equal(chunkWrites() - w2, N, "두 업로드 프로세스가 같은 조각을 올림");
        if (backend === "github") assert.equal(forge.stats.commits - c2, 1);
        // 죽은 프로세스의 잠금은 치우고 올린다
        fs.writeFileSync(path.join(A.TENSEI_HOME, "locks", "worker.lock"), JSON.stringify({ pid: 2147480000, at: Date.now() }));
        say(big, "오래된 잠금");
        assert.match(await run(E, "upload", "big"), /✓ big: 저장소에 올렸습니다/);
        assert.match(fs.readFileSync(path.join(A.TENSEI_HOME, "logs", "upload.log"), "utf8"), /오래된 잠금을 치움: worker\.lock/);
        ok("업로드 프로세스는 한 번에 하나 (동시에 띄워도 조각은 한 번씩), 죽은 프로세스의 잠금은 치움");

        // 3. 느린 저장소에서도 Stop 훅은 바로 끝난다. 결과는 다 올라간 뒤 다음 턴에 알린다.
        await run(A, "config", "--interval", "60");
        say(big, crypto.randomBytes(600 * 1024).toString("base64"));
        forge.limits.delayMs = 700;
        forge.limits.delayMatch = /git\/blobs$|repository\/commits$/;
        const t0 = Date.now();
        const quick = await hook(big, { TENSEI_HOOK_WAIT_MS: "200" });
        const took = Date.now() - t0;
        assert.ok(took < 4000, `훅이 ${took}ms 걸림`);
        // 지난번(직접 올리기) 결과는 알릴 수 있지만, 이번 턴까지 올렸다고는 하지 않는다.
        assert.ok(!quick.includes("지금까지의 대화를"), `다 올리기 전에 올렸다고 알림: ${quick}`);
        await workersIdle(A, 60000, { started: true });
        forge.limits.delayMs = 0;
        assert.match(uploadNotice(await hook(big)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
        ok(`느린 저장소: 훅은 ${took}ms 만에 끝나고, 다 올라간 뒤에만 올렸다고 알림`);

        // 3b. 업로드 프로세스가 도중에 죽으면 (작업 관리자 등): 다음 턴은 '올리는 중'이라고 하지 않고, 간격과 상관없이 이어서 올린다
        const workerLock = path.join(A.TENSEI_HOME, "locks", "worker.lock");
        const runningPid = () => {
          for (const f of fs.readdirSync(uploads).filter((n) => n.endsWith(".json"))) {
            const pid = JSON.parse(fs.readFileSync(path.join(uploads, f), "utf8")).running?.pid;
            if (pid) return pid;
          }
          return null;
        };
        say(big, crypto.randomBytes(900 * 1024).toString("base64"));
        forge.limits.delayMs = 800;
        forge.limits.delayMatch = /git\/blobs$|repository\/commits$/;
        const killEnv = later(E);
        await sh("tensei.mjs", ["hook", "stop"], { ...killEnv, TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
        await waitFor(() => runningPid(), "업로드 시작");
        const dead = runningPid();
        process.kill(dead);
        await waitFor(() => { try { process.kill(dead, 0); return false; } catch { return true; } }, "업로드 프로세스 종료");
        assert.ok(fs.readdirSync(path.join(A.TENSEI_HOME, "queue")).some((f) => f.includes(".taken-")), "죽은 업로드가 가져간 항목이 없음");
        forge.limits.delayMs = 0;
        // 같은 시계(간격 안)의 다음 턴: 죽은 업로드를 알아보고 이어서 올린 뒤 알린다
        const after = uploadNotice(await sh("tensei.mjs", ["hook", "stop"], killEnv, JSON.stringify(big)));
        assert.match(after, /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/, `죽은 업로드 뒤 알림: ${after}`);
        await workersIdle(A);
        assert.ok(!fs.readdirSync(path.join(A.TENSEI_HOME, "queue")).some((f) => f.includes(".taken-")), "죽은 업로드의 항목이 남음");
        assert.ok(!fs.existsSync(workerLock));
        ok("업로드 프로세스가 죽어도 다음 턴은 '올리는 중'이라 하지 않고 이어서 올림");

        // 4. 예전(압축하지 않은) 조각과 새(압축한) 조각을 모두 원본 그대로 복원
        const legacyText = Buffer.from(line({ type: "user", message: { role: "user", content: "예전 형식 세션" }, cwd: cwdA }) + "z".repeat(300 * 1024) + "\n");
        const parts = [legacyText.subarray(0, 256 * 1024), legacyText.subarray(256 * 1024)];
        parts.forEach((p, i) => raw.write(`machines/pcOld/sessions/L1/000${i}.part.enc`, sealLegacy(key, p)));
        raw.write("machines/pcOld/index.json.enc", sealLegacy(key, Buffer.from(JSON.stringify({ sessions: { L1: { sessionId: "L1", machine: "pcOld", cwd: cwdA, title: "예전 형식 세션", messages: 1, bytes: legacyText.length, parts: 2, updatedAt: new Date(Date.now() - 12 * 60 * 1000).toISOString() } } }))));
        const old = JSON.parse(await run(B, "pull", "pcOld", "L1", "--cwd", cwdA));
        assert.ok(fs.readFileSync(old.transcript).equals(legacyText), "예전 형식 조각 복원이 원본과 다름");
        assert.equal(old.lastBackupAge, "12분 전");
        // B 가 이어 쓰면 새 형식으로 올라가고, 다시 읽어도 같다
        fs.appendFileSync(old.transcript, line({ type: "user", message: { role: "user", content: "새 형식으로" } }));
        await sh("tensei.mjs", ["upload", "L1"], B);
        assert.ok(raw.files().has("machines/pcB/sessions/L1/0001.br.enc"));
        const again = JSON.parse(await run(A, "pull", "pcB", "L1", "--cwd", cwdA));
        assert.ok(fs.readFileSync(again.transcript).equals(fs.readFileSync(old.transcript)), "새 형식 조각 복원이 원본과 다름");
        ok("예전(압축 없음)·새(brotli) 조각 모두 원본과 바이트까지 같게 복원");

        // 5. 올리는 사이 다른 PC가 키를 바꾸면 (표식을 직접 바꿔 흉내 낸다): 커밋 직전에 알아보고 예전 키로 커밋하지 않는다
        const markerBuf = raw.files().get("tensei-key.json");
        const indexBefore = raw.files().get("machines/pcA/index.json.enc");
        say(big, crypto.randomBytes(900 * 1024).toString("base64"));
        forge.limits.delayMs = 600;
        forge.limits.delayMatch = /git\/blobs$|repository\/commits$/;
        const kcEnv = later(E);
        await sh("tensei.mjs", ["hook", "stop"], { ...kcEnv, TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
        await waitFor(() => runningPid(), "업로드 시작");
        const m = JSON.parse(markerBuf.toString("utf8"));
        raw.write("tensei-key.json", Buffer.from(JSON.stringify({ ...m, keyId: "0123456789abcdef", root: "k/0123456789abcdef" })));
        await workersIdle(A, 60000, { started: true });
        forge.limits.delayMs = 0;
        assert.ok(raw.files().get("machines/pcA/index.json.enc").equals(indexBefore), "키가 바뀐 뒤 예전 위치의 인덱스를 고침");
        assert.ok(![...raw.files().keys()].some((k) => k.startsWith("k/")), "바뀐 키의 위치에 썼음");
        assert.match(uploadNotice(await sh("tensei.mjs", ["hook", "stop"], kcEnv, JSON.stringify(big))), /^⚠ tensei: 저장소의 암호화 키가 바뀌었습니다/);
        raw.write("tensei-key.json", markerBuf);
        ok("올리는 사이 키가 바뀌면 커밋 직전에 멈춤 (예전 키로 인덱스·바통을 쓰지 않음)");

        // 6. 이 PC에서 올리는 중에 키를 바꾸면: 업로드가 끝나기를 기다렸다가 바꾼다. 새 대화가 예전 키·예전 위치에 남지 않는다.
        say(big, crypto.randomBytes(900 * 1024).toString("base64"));
        forge.limits.delayMs = 1500;
        forge.limits.delayMatch = /git\/blobs$|repository\/commits$/;
        await sh("tensei.mjs", ["hook", "stop"], { ...later(E), TENSEI_HOOK_WAIT_MS: "200" }, JSON.stringify(big));
        await waitFor(() => runningPid(), "업로드 시작");
        const uploader = JSON.parse(fs.readFileSync(workerLock, "utf8")).pid;
        const rekeying = shAll("tensei.mjs", ["rekey", "--yes"], E);
        // 업로드가 끝나면 저장소를 다시 빠르게 (키 바꾸기는 느린 저장소를 기다리지 않아도 된다)
        await waitFor(() => { try { process.kill(uploader, 0); return false; } catch { return true; } }, "업로드 끝", 60000);
        forge.limits.delayMs = 0;
        const rk = await rekeying;
        assert.match(rk.stderr, /백그라운드 업로드가 끝나기를 기다리는 중/);
        assert.match(rk.stdout, /✓ 키를 바꿨습니다/);
        await workersIdle(A);
        const after6 = [...raw.files().keys()];
        assert.ok(!after6.some((k) => k.startsWith("machines/") || k.startsWith("batons/")), `예전 위치에 남은 파일: ${after6.filter((k) => k.startsWith("machines/") || k.startsWith("batons/")).join(", ")}`);
        const newRoot = JSON.parse(raw.files().get("tensei-key.json").toString("utf8")).root;
        assert.ok(after6.includes(`${newRoot}/machines/pcA/index.json.enc`));
        const original = fs.readFileSync(big.transcript_path);
        const back = JSON.parse(await run(A, "pull", "pcA", "big", "--cwd", cwdA));
        assert.ok(fs.readFileSync(back.transcript).equals(original), "키를 바꾼 뒤 복원한 대화가 원본과 다름");
        ok("올리는 중에 rekey: 업로드가 끝나기를 기다렸다가 바꿈 (예전 위치에 새 대화가 남지 않고, 새 키로 원본 그대로 복원)");

        await workersIdle(A);
        await workersIdle(B);
      } finally {
        // 바꾼 forge.limits 를 되돌린다 (실패하면 다음 테스트에 남지 않게)
        forge.limits.fail = null;
        forge.limits.delayMs = 0;
        forge.limits.delayMatch = null;
        cleanup(T);
      }
    });
  }
});
