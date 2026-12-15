import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { useForge, ok, sh, mcpCall, makeEnv, cleanup, codeLine, transcript, say } from "../helpers/e2e.mjs";

const forge = await useForge();

// 다른 PC로 넘어간 세션: 바통을 가져간 PC(B)가 자기 사본을 올리면, 원래 PC(A)의 목록에서는 숨기고 B 의 목록에만 한 번 보여 준다.
// B 가 아직 올리지 않았으면 A 의 목록은 그대로, B 가 자기 사본을 지우면 A 의 목록에 다시 보인다.
describe("넘어간 세션", () => {
  for (const backend of ["folder", "github", "gitlab"]) {
    test(`[${backend}] 바통을 가져간 PC가 올리면 원래 PC의 목록에서 숨김, 지우면 다시 보임`, async () => {
      forge.repos.clear();
      const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-moved-${backend}-`));
      try {
        const store = path.join(T, "shared");
        const A = makeEnv(T, "A"), B = makeEnv(T, "B");
        const run = (E, ...args) => sh("tensei.mjs", args, E);
        const storeArgs = backend === "folder" ? ["--store", store] : [];
        console.log(`\n[${backend}, 넘어간 세션]`);
        await run(A, "init", "--machine", "pcA", ...(backend === "folder" ? ["--backend", "folder", ...storeArgs] : ["--backend", backend, "--repo", "tensei-sessions"]));
        const code = codeLine(await run(A, "link"));
        await sh("tensei.mjs", ["join", "--machine", "pcB", ...storeArgs], { ...B, TENSEI_CONNECT: code });
        const listed = async (E, m, extra = {}) => {
          const r = await mcpCall(E, "tensei_list_sessions", { machine: m, ...extra });
          assert.equal(r.isError, false, r.text);
          return { byId: Object.fromEntries(r.json.map((s) => [s.sessionId, s])), notes: r.notes };
        };
        const machines = async (E) => Object.fromEntries(JSON.parse(await run(E, "machines")).map((x) => [x.machine, [x.sessions, x.movedAway]]));
        const hiddenLine = /다른 기기로 넘어간 세션 1개는 숨김 \(pcB에서 이어 감\)/;

        const s1 = transcript(A, "s1", "옮겨 갈 세션");
        transcript(A, "k1", "A 에 남는 세션");
        await run(A, "upload", "s1");
        await run(A, "upload", "k1");

        // B 가 바통만 가져가고 아직 올리지 않았다: A 의 사본이 아직 유일하므로 그대로 보인다 (바통 표시만)
        await run(B, "take", "s1");
        let a = await listed(B, "pcA", { includeMoved: true });
        assert.equal(a.byId.s1.holder, "pcB");
        assert.equal(a.byId.s1.movedTo, undefined, "B 가 올리기 전인데 넘어간 것으로 봄");
        assert.equal(a.byId.s1.from, undefined);
        a = await listed(B, "pcA");
        assert.ok(a.byId.s1, "B 가 올리기 전인데 A 의 목록에서 숨김");
        assert.deepEqual(a.notes, []);
        let out = await run(B, "list", "pcA");
        assert.match(out, /s1 +\[pcB\] +옮겨 갈 세션/);
        assert.doesNotMatch(out, /넘어간 세션/);
        assert.deepEqual((await machines(A)).pcA, [2, 0]);
        ok("바통만 가져가고 올리기 전: 원래 PC의 목록 그대로 (바통 표시만)");

        // B 가 자기 사본을 올린다: A 의 목록에서는 movedTo, B 의 목록에서는 from
        const s1b = transcript(B, "s1", "옮겨 갈 세션");
        say(s1b, "B 에서 이어 간 답");
        await run(B, "upload", "s1");
        a = await listed(A, "pcA", { includeMoved: true });
        assert.equal(a.byId.s1.movedTo, "pcB");
        assert.equal(a.byId.s1.holder, "pcB");
        assert.equal(a.byId.s1.from, undefined, "A 의 목록에 from: pcA 를 붙임");
        assert.equal(a.byId.k1.movedTo, undefined);
        const b = await listed(A, "pcB");
        assert.equal(b.byId.s1.from, "pcA");
        assert.equal(b.byId.s1.holder, "pcB");
        assert.equal(b.byId.s1.movedTo, undefined);
        assert.deepEqual(b.notes, []);
        // MCP 는 기본으로 숨기고, 몇 개를 어디로 뺐는지 두 번째 글로 알린다
        a = await listed(A, "pcA");
        assert.deepEqual(Object.keys(a.byId), ["k1"]);
        assert.equal(a.notes.length, 1);
        assert.match(a.notes[0], hiddenLine);
        assert.deepEqual(await machines(A), { pcA: [1, 1], pcB: [1, 0] });
        ok("B 가 올린 뒤: A 의 항목에 movedTo pcB, B 의 항목에 from pcA, 컴퓨터 목록은 B 아래에서만 셈");

        // CLI: 기본은 숨기고 한 줄로 알림, --all 이면 → pcB 로 표시
        out = await run(A, "list", "pcA");
        assert.doesNotMatch(out, /s1/);
        assert.match(out, /k1 +\[pcA\]/);
        assert.match(out, hiddenLine);
        assert.match(out, /tensei list pcA --all/);
        out = await run(A, "list", "pcA", "--all");
        assert.match(out, /s1 +\[pcB\] +옮겨 갈 세션 .*→ pcB/);
        assert.doesNotMatch(out, /넘어간 세션/);
        assert.match(await run(A, "list", "pcB"), /s1 +\[pcB\] +옮겨 갈 세션 .*\(pcA에서 넘어옴\)/);
        const en = await run({ ...A, TENSEI_LANG: "en" }, "list", "pcA");
        assert.match(en, /1 session moved to other devices hidden \(continued on pcB\)/);
        ok("CLI 목록: 넘어간 세션은 숨기고 한 줄로 알림 (--all 이면 → pcB)");

        // A 가 바통을 다시 가져가면 반대로: 두 사본 모두 있으니 바통을 가진 A 아래에서만 센다
        await run(A, "take", "s1");
        assert.deepEqual(await machines(A), { pcA: [2, 0], pcB: [0, 1] });
        assert.equal((await listed(A, "pcB", { includeMoved: true })).byId.s1.movedTo, "pcA");
        assert.equal((await listed(A, "pcA")).byId.s1.from, "pcB");
        await run(B, "take", "s1");
        assert.deepEqual(await machines(A), { pcA: [1, 1], pcB: [1, 0] });
        ok("바통이 돌아가면 반대로 숨김 (컴퓨터 목록도 바통을 가진 PC 아래에서만 셈)");

        // B 가 자기 사본을 지운다 (바통도 함께 지워진다): A 의 목록에 다시 그대로 보인다
        await run(B, "delete", "session", "s1", "--machine", "pcB", "--yes");
        a = await listed(A, "pcA");
        assert.equal(a.byId.s1.holder, "pcA");
        assert.equal(a.byId.s1.movedTo, undefined);
        assert.equal(a.byId.s1.from, undefined);
        assert.deepEqual(a.notes, []);
        out = await run(A, "list", "pcA");
        assert.match(out, /s1 +\[pcA\] +옮겨 갈 세션/);
        assert.doesNotMatch(out, /넘어간 세션/);
        assert.deepEqual(await machines(A), { pcA: [2, 0], pcB: [0, 0] });
        assert.ok(fs.existsSync(s1.transcript_path));
        ok("B 가 자기 사본을 지우면: A 의 목록에 다시 보임 (movedTo 없음)");
      } finally {
        cleanup(T);
      }
    });
  }
});
