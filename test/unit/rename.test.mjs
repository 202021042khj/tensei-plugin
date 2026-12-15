import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { backup, cleanRenames, getMachineSettings, listMachines, loadConfig, rekey, setMachineSettings, setup, renameMachine, deleteMachine, deleteSession, listSessions, restore, getBaton, followRename, loadState } from "../../lib/core.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- PC 이름 바꾸기 (POST /api/rename-machine) ----------
// 임시 HOME 과 임시 폴더 저장소에서만. 이 PC는 pcU (HOME 의 설정), 다른 PC들은 설정 객체만 바꿔 흉내 낸다.
test("PC 이름 바꾸기 (POST /api/rename-machine)", async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-rename-"));
  const envKeys = ["TENSEI_KEY", "TENSEI_BACKEND", "TENSEI_STORE", "TENSEI_REPO", "TENSEI_MACHINE", "TENSEI_CLAUDE_HOME"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const H = process.env.TENSEI_HOME;
  const rejects = async (p, code) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, code + " 가 나야 하는데 통과함");
    assert.equal(err.code, code, err.message);
    assert.ok(err.message);
    return err;
  };
  const crypto = await import("node:crypto");
  const open = (key, buf) => {
    assert.equal(buf.subarray(0, 4).toString(), "TNS1", "암호화되지 않음");
    const d = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(key, buf.subarray(4, 20), 32), buf.subarray(20, 32));
    d.setAuthTag(buf.subarray(32, 48));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(48)), d.final()]).toString("utf8"));
  };
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const S = path.join(T, "store");
    const proj = (id, text) => {
      const f = path.join(T, ".claude", "projects", "C--work", id + ".jsonl");
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      return f;
    };
    // 저장소 안의 파일 (경로 → 내용)
    /** @type {(dir?: string) => Map<string, any>} */
    const files = (dir = S) => new Map(fs.readdirSync(dir, { recursive: true }).map((f) => f.replaceAll("\\", "/")).filter((f) => fs.statSync(path.join(dir, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(dir, f))]));
    const snap = (dir) => JSON.stringify([...files(dir)].map(([k, v]) => [k, crypto.createHash("sha256").update(v).digest("hex")]).sort());
    const under = (p, dir) => [...files(dir).keys()].filter((k) => k.startsWith(p));

    // 이름 기록의 형식: 이름 규칙에 맞는 것만, 자기 자신을 가리키는 것은 버린다
    const cr = cleanRenames({ machines: { a: { to: "b", at: "t" }, "../x": { to: "b", at: "t" }, c: { to: "../y", at: "t" }, d: { to: "d", at: "t" }, e: { to: "f" }, __proto__: { to: "z", at: "t" } } });
    assert.deepEqual(Object.keys(cr.machines), ["a"]);
    assert.equal(Object.getPrototypeOf(cr.machines), null);

    await setup({ machine: "pcU", backend: "folder", store: S });
    const key = loadConfig().key;
    const cfgU = loadConfig();
    const cfgOf = (m) => ({ ...loadConfig(), machine: m });
    // pcU: u1. pcO: o1 (pcU 가 이어받음), o2 (지움), o3 (바통은 pcO), 백업 설정
    const u1 = proj("u1", "pcU 의 세션");
    assert.equal((await backup(cfgU, { sessionId: "u1", transcriptPath: u1 })).status, "uploaded");
    const o1 = proj("o1", "pcO 의 세션 하나 " + "x".repeat(300 * 1024));
    for (const [id, f] of [["o1", o1], ["o2", proj("o2", "지울 세션")], ["o3", proj("o3", "pcO 의 세션 셋")]]) assert.equal((await backup(cfgOf("pcO"), { sessionId: id, transcriptPath: f })).status, "uploaded");
    await deleteSession(cfgU, { machine: "pcO", sessionId: "o2" });
    await setMachineSettings(cfgU, { machine: "pcO", interval: 120 });
    const restored = await restore(cfgOf("pcU"), { machine: "pcO", sessionId: "o1", targetCwd: path.join(T, "work") });
    assert.equal(restored.baton.holder, "pcU");
    const beforeFiles = files();
    const pcOFiles = [...beforeFiles.keys()].filter((k) => k.startsWith("machines/pcO/"));
    assert.ok(pcOFiles.some((k) => k.endsWith(".br.enc")) && pcOFiles.includes("machines/pcO/settings.json.enc"));

    // 실패: 이름 규칙, 없는 PC, 이미 있는 이름(대소문자만 달라도). 저장소는 그대로
    const s0 = snap();
    for (const to of ["../x", "", "  ", "a/b", "a b", "__proto__", 5, null, undefined]) await rejects(renameMachine(cfgU, { machine: "pcO", to }), "MACHINE_NAME_INVALID");
    await rejects(renameMachine(cfgU, { machine: "../pcO", to: "pcN" }), "MACHINE_NAME_INVALID");
    await rejects(renameMachine(cfgU, { to: "pcN" }), "MACHINE_NAME_INVALID");
    const nf = await rejects(renameMachine(cfgU, { machine: "pcZ", to: "pcN" }), "MACHINE_NOT_FOUND");
    assert.deepEqual([...nf.params.machines].sort(), ["pcO", "pcU"]);
    for (const to of ["pcU", "PCU", "PCO", "pcu"]) {
      const e = await rejects(renameMachine(cfgU, { machine: "pcO", to }), "MACHINE_EXISTS");
      assert.deepEqual(e.params, { machine: to, reason: "exists" });
    }
    await rejects(renameMachine({ ...cfgU, backend: null }, { machine: "pcO", to: "pcN" }), "NOT_CONFIGURED");
    assert.deepEqual(await renameMachine(cfgU, { machine: "pcO", to: "pcO" }), { machine: "pcO", thisMachine: false });
    assert.equal(snap(), s0, "거절한 요청(또는 같은 이름)이 저장소를 바꿈");
    // 인덱스를 이 키로 풀 수 없는 PC (다른 키로 올린 기록): 고치지 못한 인덱스를 옮기지 않고 아무것도 바꾸지 않는다
    fs.mkdirSync(path.join(S, "machines", "pcG"), { recursive: true });
    fs.writeFileSync(path.join(S, "machines", "pcG", "index.json.enc"), Buffer.concat([Buffer.from("TNS1"), crypto.randomBytes(80)]));
    const s1 = snap();
    await rejects(renameMachine(cfgU, { machine: "pcG", to: "pcH" }), "DECRYPT_FAILED");
    assert.equal(snap(), s1, "풀 수 없는 인덱스의 PC를 옮김");
    fs.rmSync(path.join(S, "machines", "pcG"), { recursive: true, force: true });
    ok("PC 이름 바꾸기 실패: 이름 규칙·없는 PC·이미 있는 이름(대소문자만 달라도) → 저장소 그대로");

    // 다른 PC(pcO → pcN): 모든 파일을 내용 그대로 옮기고, 인덱스는 새 이름으로 다시 암호화, 바통·삭제 기록·이름 기록을 고친다
    assert.deepEqual(await renameMachine(cfgU, { machine: "pcO", to: " pcN " }), { machine: "pcN", thisMachine: false });
    const after = files();
    assert.deepEqual(under("machines/pcO/"), [], "예전 이름 아래에 남음");
    for (const k of pcOFiles) {
      const nk = k.replace("machines/pcO/", "machines/pcN/");
      assert.ok(after.has(nk), nk + " 가 옮겨지지 않음");
      if (!k.endsWith("index.json.enc")) assert.ok(after.get(nk).equals(beforeFiles.get(k)), nk + " 내용이 바뀜");
    }
    const idxN = open(key, after.get("machines/pcN/index.json.enc"));
    assert.deepEqual(Object.keys(idxN.sessions).sort(), ["o1", "o3"]);
    assert.ok(Object.values(idxN.sessions).every((m) => m.machine === "pcN"), "인덱스의 PC 이름이 그대로");
    assert.equal(open(key, after.get("batons/o3.json.enc")).holder, "pcN");
    assert.deepEqual([open(key, after.get("batons/o1.json.enc")).holder, open(key, after.get("batons/o1.json.enc")).from], ["pcU", "pcN"]);
    assert.ok(after.get("batons/u1.json.enc").equals(beforeFiles.get("batons/u1.json.enc")), "상관없는 바통을 고침");
    const tombAfter = open(key, after.get("deleted.json.enc"));
    assert.ok(tombAfter.sessions.pcN.o2 && !tombAfter.sessions.pcO, "삭제 기록이 새 이름으로 옮겨지지 않음");
    const renAfter = open(key, after.get("renamed.json.enc"));
    assert.deepEqual(Object.keys(renAfter.machines), ["pcO"]);
    assert.equal(renAfter.machines.pcO.to, "pcN");
    assert.ok(!after.has("renamed.json"), "평문 이름 기록이 있음");
    assert.ok(![...after.values()].some((b) => b.includes(Buffer.from("pcN"))), "새 이름이 평문으로 남음");
    assert.equal(loadConfig().machine, "pcU", "다른 PC의 이름을 바꿨는데 이 PC의 이름이 바뀜");
    assert.deepEqual((await listMachines(cfgU)).map((m) => m.machine).sort(), ["pcN", "pcU"]);
    assert.deepEqual((await listSessions(cfgU, "pcN")).map((x) => x.sessionId).sort(), ["o1", "o3"]);
    assert.equal((await getMachineSettings(cfgU, "pcN")).interval, 120, "백업 설정이 옮겨지지 않음");
    const back = await restore(cfgOf("pcU"), { machine: "pcN", sessionId: "o1", targetCwd: path.join(T, "work") });
    // 이어받기는 작업 폴더 경로만 바꾼다. 되돌려 견주면 원래 대화 기록과 같아야 한다 (옮긴 조각이 그대로 풀림)
    const pathInJson = (p) => JSON.stringify(p).slice(1, -1);
    assert.equal(fs.readFileSync(back.transcript, "utf8").split(pathInJson(path.join(T, "work"))).join(pathInJson("C:\\work")), fs.readFileSync(o1, "utf8"), "옮긴 조각으로 이어받은 대화가 다름");
    ok("다른 PC 이름 바꾸기: 조각·설정은 내용 그대로 옮김, 인덱스·바통(holder, from)·삭제 기록을 새 이름으로, 이름 기록은 암호화");

    // 예전 이름의 PC(pcO)가 다음에 올리면: 예전 이름으로 올리지 않고 새 이름을 받아 써서 그 아래로 (바뀐 조각만)
    const oldPc = cfgOf("pcO");
    fs.appendFileSync(path.join(T, ".claude", "projects", "C--work", "o3.jsonl"), JSON.stringify({ type: "user", message: { role: "user", content: "이름이 바뀐 뒤" } }) + "\n");
    const r3 = await backup(oldPc, { sessionId: "o3", transcriptPath: path.join(T, ".claude", "projects", "C--work", "o3.jsonl") });
    assert.equal(oldPc.machine, "pcN", "올리는 쪽이 새 이름을 받아 쓰지 않음");
    assert.deepEqual([r3.status, r3.written], ["uploaded", 1], "새 이름 아래로 바뀐 조각만 올리지 않음");
    assert.match((await listSessions(cfgU, "pcN")).find((x) => x.sessionId === "o3").title, /pcO 의 세션 셋/);
    assert.deepEqual(under("machines/pcO/"), [], "예전 이름으로 올림");
    assert.equal(loadConfig().machine, "pcU", "다른 PC의 설정 파일을 바꿈 (이 HOME 은 pcU 의 것)");
    // 지운 세션(o2)은 새 이름에서도 지운 채로
    assert.equal((await backup(cfgOf("pcO"), { sessionId: "o2", transcriptPath: proj("o2", "지운 세션의 다음 턴") })).status, "deleted");
    assert.deepEqual(under("machines/pcN/sessions/o2"), [], "지운 세션이 새 이름 아래 되살아남");
    ok("예전 이름의 PC가 올리면 새 이름을 받아 써서 그 아래로 (예전 이름으로는 올리지 않음, 지운 세션도 그대로)");

    // 다른 PC의 예전 이름은 다른 PC에 붙일 수 없다. 같은 PC를 되돌리는 것은 된다 (A→B→A), 잇달아 바꾸면 모두 마지막 이름으로
    const rs = await rejects(renameMachine(cfgU, { machine: "pcU", to: "pcO" }), "MACHINE_EXISTS");
    assert.equal(rs.params.reason, "renamed");
    await rejects(renameMachine(cfgU, { machine: "pcU", to: "PCO" }), "MACHINE_EXISTS");
    await renameMachine(cfgU, { machine: "pcN", to: "pcO" });
    assert.deepEqual(Object.fromEntries(Object.entries(open(key, files().get("renamed.json.enc")).machines).map(([k, v]) => [k, v.to])), { pcN: "pcO" });
    await renameMachine(cfgU, { machine: "pcO", to: "pcN" });
    await renameMachine(cfgU, { machine: "pcN", to: "pcM" });
    assert.deepEqual(Object.fromEntries(Object.entries(open(key, files().get("renamed.json.enc")).machines).map(([k, v]) => [k, v.to])), { pcO: "pcM", pcN: "pcM" });
    const stale = cfgOf("pcO");
    assert.deepEqual(await followRename(stale), { from: "pcO", to: "pcM" });
    assert.equal(stale.machine, "pcM");
    assert.deepEqual((await listMachines(cfgU)).map((m) => m.machine).sort(), ["pcM", "pcU"]);
    ok("예전 이름은 다른 PC에 못 붙임 (reason renamed), 되돌리기는 됨, 잇달아 바꾸면 예전 이름 모두 마지막 이름으로");

    // 지운 PC의 이름도 붙일 수 없다 (그 PC가 몰래 되살아나 섞이지 않게)
    assert.equal((await backup(cfgOf("pcD"), { sessionId: "d1", transcriptPath: proj("d1", "지울 PC") })).status, "uploaded");
    await deleteMachine(cfgU, { machine: "pcD" });
    assert.equal((await rejects(renameMachine(cfgU, { machine: "pcM", to: "pcD" }), "MACHINE_EXISTS")).params.reason, "deleted");
    await rejects(renameMachine(cfgU, { machine: "pcD", to: "pcQ" }), "MACHINE_NOT_FOUND");
    ok("지운 PC의 이름은 MACHINE_EXISTS (reason deleted), 지운 PC는 MACHINE_NOT_FOUND");

    // 올리는 사이 다른 PC(대시보드)가 이 PC의 이름을 바꾸면 (폴더는 조각이 바로 닿는다): 다음 조각을 쓰기 전에 알아보고
    // 새 이름을 받아 써서 새 이름 아래로 끝까지 올린다. 예전 이름 아래 남는 것이 없다. 인덱스가 아직 없던 첫 업로드도 같다.
    // 이름 바꾸기는 다른 프로세스로, 조각 하나가 올라간 순간에 (그동안 이 프로세스는 멈춰 있다) 한다.
    const renameElsewhere = (machine, to) =>
      execFileSync(process.execPath, ["--input-type=module", "-e", "import { renameMachine, loadConfig } from " + JSON.stringify(new URL("../../lib/core.mjs", import.meta.url).href) + "; await renameMachine(loadConfig(), { machine: " + JSON.stringify(machine) + ", to: " + JSON.stringify(to) + " });"], { env: process.env, stdio: "pipe" });
    const bigLine = (n) => JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: crypto.randomBytes(n).toString("base64") }] } }) + "\n";
    for (const [m, to, first] of /** @type {[string, string, boolean][]} */ ([["pcK", "pcL", false], ["pcW", "pcX", true]])) {
      const id = m.toLowerCase() + "1";
      const tr = proj(id, m + " 의 세션");
      const pc = cfgOf(m);
      if (!first) assert.equal((await backup(pc, { sessionId: id, transcriptPath: tr })).status, "uploaded");
      fs.appendFileSync(tr, bigLine(700 * 1024));
      let fired = 0;
      const r = await backup(pc, { sessionId: id, transcriptPath: tr }, { onProgress: (p) => { if (p.done === 1 && !fired++) renameElsewhere(m, to); } });
      assert.ok(fired >= 1, "올리는 중에 이름을 바꾸지 못함");
      assert.equal(r.status, "uploaded", JSON.stringify(r));
      assert.equal(pc.machine, to, "올리던 쪽이 새 이름을 받아 쓰지 않음");
      assert.deepEqual(under("machines/" + m + "/"), [], "예전 이름 아래에 올리던 조각이 남음 (" + m + ")");
      const idx = open(key, files().get("machines/" + to + "/index.json.enc"));
      assert.deepEqual([idx.sessions[id].bytes, idx.sessions[id].machine], [fs.statSync(tr).size, to]);
      // 다른 폴더로 이어받아 (원래 대화 기록 파일을 덮지 않게) 경로만 되돌려 견준다
      const got = await restore(cfgOf("pcU"), { machine: to, sessionId: id, targetCwd: path.join(T, "race") });
      assert.notEqual(path.resolve(got.transcript), path.resolve(tr));
      assert.equal(fs.readFileSync(got.transcript, "utf8").split(pathInJson(path.join(T, "race"))).join(pathInJson("C:\\work")), fs.readFileSync(tr, "utf8"), "새 이름 아래 세션을 이어받은 내용이 다름 (" + m + ")");
    }
    ok("올리는 중에 다른 PC가 이름을 바꾸면: 다음 조각 전에 알아보고 새 이름 아래로 끝까지 (예전 이름 아래 남는 것 없음, 첫 업로드도)");

    // 이 PC(pcU → pcV): 저장소와 함께 이 PC의 설정·올린 기록도 바로 새 이름으로. 다음 백업은 바뀐 조각만
    process.env.TENSEI_MACHINE = "pcU";
    await rejects(renameMachine(loadConfig(), { machine: "pcU", to: "pcV" }), "MACHINE_ENV");
    delete process.env.TENSEI_MACHINE;
    const stU = Object.keys(loadState()).filter((k) => k.includes(":pcU:"));
    assert.ok(stU.length >= 2);
    assert.deepEqual(await renameMachine(loadConfig(), { machine: "pcU", to: "pcV" }), { machine: "pcV", thisMachine: true });
    assert.equal(loadConfig().machine, "pcV", "이 PC의 설정이 바뀌지 않음");
    assert.ok(!Object.keys(loadState()).some((k) => k.includes(":pcU:")), "올린 기록이 예전 이름으로 남음");
    assert.equal(Object.keys(loadState()).filter((k) => k.includes(":pcV:")).length, stU.length);
    assert.equal((await backup(loadConfig(), { sessionId: "u1", transcriptPath: u1 })).status, "unchanged", "올린 기록이 옮겨지지 않음");
    proj("u1", "이름을 바꾼 뒤의 턴");
    const ru = await backup(loadConfig(), { sessionId: "u1", transcriptPath: u1 });
    assert.deepEqual([ru.status, ru.written], ["uploaded", 1]);
    assert.deepEqual(under("machines/pcU/"), []);
    assert.equal(open(key, files().get("batons/o1.json.enc")).holder, "pcV", "이 PC가 가진 바통이 새 이름으로 바뀌지 않음");
    assert.equal((await getBaton(loadConfig(), "u1")).holder, "pcV");
    assert.equal((await listMachines(loadConfig())).find((m) => m.isThisMachine).machine, "pcV");
    ok("이 PC 이름 바꾸기: 설정·올린 기록을 바로 새 이름으로 (다음 백업은 바뀐 조각만), 이 PC의 바통도, TENSEI_MACHINE 이면 MACHINE_ENV");

    // 키를 바꿔도(rekey) 이름 기록은 새 위치로 옮긴다. 아직 받아 쓰지 않은 PC도 새 이름으로 간다
    await rekey(loadConfig());
    const root2 = JSON.parse(fs.readFileSync(path.join(S, "tensei-key.json"), "utf8")).root;
    assert.ok(files().has(root2 + "/renamed.json.enc") && !files().has("renamed.json.enc"), "이름 기록이 새 위치로 옮겨지지 않음");
    const late = cfgOf("pcN");
    assert.equal((await backup(late, { sessionId: "o3", transcriptPath: path.join(T, ".claude", "projects", "C--work", "o3.jsonl"), revive: true })).status, "uploaded");
    assert.equal(late.machine, "pcM");
    assert.deepEqual(under(root2 + "/machines/pcN/"), []);
    ok("키 교체: 이름 기록도 새 키·새 위치로, 아직 받아 쓰지 않은 PC도 새 이름으로");

    // 암호화 없이 쓰는 폴더: 이름 기록도 평문, 나머지는 같다
    const P = path.join(T, "plain");
    fs.rmSync(path.join(H, "key"), { force: true }); // 이 PC의 키를 쓰지 않게 (setup 은 있는 키를 그대로 쓴다)
    await setup({ machine: "pcP", backend: "folder", store: P, encrypt: false });
    const pp = proj("p1", "평문 세션");
    assert.equal((await backup(loadConfig(), { sessionId: "p1", transcriptPath: pp })).status, "uploaded");
    assert.equal((await backup(cfgOf("pcQ"), { sessionId: "q1", transcriptPath: proj("q1", "평문 다른 PC") })).status, "uploaded");
    const chunkQ = files(P).get("machines/pcQ/sessions/q1/0000.br");
    assert.deepEqual(await renameMachine(loadConfig(), { machine: "pcQ", to: "pcR" }), { machine: "pcR", thisMachine: false });
    assert.ok(files(P).get("machines/pcR/sessions/q1/0000.br").equals(chunkQ));
    assert.equal(JSON.parse(files(P).get("machines/pcR/index.json")).sessions.q1.machine, "pcR");
    assert.equal(JSON.parse(files(P).get("batons/q1.json")).holder, "pcR");
    assert.equal(JSON.parse(files(P).get("renamed.json")).machines.pcQ.to, "pcR");
    assert.deepEqual(under("machines/pcQ", P), []);
    await renameMachine(loadConfig(), { machine: "pcP", to: "pcS" });
    assert.equal(loadConfig().machine, "pcS");
    assert.equal(loadConfig().key, null);
    ok("암호화 없이 쓰는 폴더도: 다른 PC·이 PC 이름 바꾸기");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "queue", "uploads", "schedule.json", "locks"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
});
