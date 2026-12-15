import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { backup, cleanSettings, getMachineSettings, listMachines, loadConfig, rekey, saveInterval, setMachineSettings, setup } from "../../lib/core.mjs";
import { setIntervalMinutes, syncSettings, uploadNow } from "../../lib/uploader.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- PC마다의 백업 설정 (GET/POST /api/machine-settings, GET /api/machines 의 interval) ----------
// 임시 HOME(test/helpers/unit-env.mjs)과 임시 폴더 저장소에서만. 이 PC는 pcU (HOME 의 설정), 다른 PC pcO 는 설정 객체만 바꿔 흉내 낸다.
test("PC마다의 백업 설정 (GET/POST /api/machine-settings, GET /api/machines 의 interval)", async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-settings-"));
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
    assert.ok(err, `${code} 가 나야 하는데 통과함`);
    assert.equal(err.code, code, err.message);
    assert.ok(err.message);
    return err;
  };
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const S = path.join(T, "store");
    const proj = (id, text) => {
      const f = path.join(T, ".claude", "projects", "C--work", `${id}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.appendFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      return f;
    };
    const settingsFile = (m) => path.join(S, "machines", m, "settings.json.enc");

    // 저장소에서 읽은 설정의 형식: 간격·시각이 맞아야 하고 나머지는 버린다
    assert.equal(cleanSettings(null), null);
    assert.equal(cleanSettings({ interval: 7, updatedAt: "2026-12-11T00:00:00.000Z" }), null);
    assert.equal(cleanSettings({ interval: 60, updatedAt: "어제" }), null);
    assert.equal(cleanSettings({ interval: "60", updatedAt: "2026-12-11T00:00:00.000Z" }), null);
    assert.deepEqual(cleanSettings({ interval: 0, updatedAt: "2026-12-11T00:00:00.000Z", applied: "x", evil: 1 }), { v: 1, interval: 0, updatedAt: "2026-12-11T00:00:00.000Z", applied: null });

    await setup({ machine: "pcU", backend: "folder", store: S });
    const cfgU = loadConfig();
    assert.equal(cfgU.intervalAt, null, "간격을 정한 적이 없는데 시각이 있음");
    const cfgO = { ...cfgU, machine: "pcO", interval: 60, intervalAt: null };
    // 두 PC 모두 저장소에 세션 하나씩
    assert.equal((await backup(cfgU, { sessionId: "u1", transcriptPath: proj("u1", "pcU 세션") })).status, "uploaded");
    assert.equal((await backup(cfgO, { sessionId: "o1", transcriptPath: proj("o1", "pcO 세션") })).status, "uploaded");

    // 아무도 적지 않았으면 다른 PC는 모름(null), 이 PC는 이 PC의 설정. 맞출 때도 쓰지 않는다 (정한 적 없는 기본값은 적지 않음)
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), { machine: "pcO", interval: null, pending: false, updatedAt: null });
    assert.deepEqual(await getMachineSettings(cfgU, "pcU"), { machine: "pcU", interval: 60, pending: false, updatedAt: null });
    assert.deepEqual((await listMachines(cfgU)).map((m) => [m.machine, m.interval]).sort(), [["pcO", null], ["pcU", 60]]);
    assert.equal((await syncSettings()).action, "none");
    assert.ok(!fs.existsSync(settingsFile("pcU")), "정한 적 없는 기본값을 저장소에 적음");

    // 실패: 이름·간격·없는 PC. 아무것도 쓰지 않는다
    await rejects(getMachineSettings(cfgU, "../x"), "MACHINE_NAME_INVALID");
    const nf = await rejects(getMachineSettings(cfgU, "pcZ"), "MACHINE_NOT_FOUND");
    assert.deepEqual([...nf.params.machines].sort(), ["pcO", "pcU"]);
    for (const bad of [7, 2000, "x", 1.5, null]) await rejects(setMachineSettings(cfgU, { machine: "pcO", interval: bad }), "INTERVAL_INVALID");
    await rejects(setMachineSettings(cfgU, { machine: "pcZ", interval: 60 }), "MACHINE_NOT_FOUND");
    await rejects(setMachineSettings(cfgU, { machine: "__proto__", interval: 60 }), "MACHINE_NAME_INVALID");
    assert.ok(!fs.existsSync(path.join(S, "machines", "pcZ")), "없는 PC의 설정을 만듦");
    assert.ok(!fs.existsSync(settingsFile("pcO")));

    // 다른 PC의 간격 적기: 암호화해서, 그 PC가 받아 쓰기 전까지 pending. 같은 값이면 다시 쓰지 않는다
    const setO = await setMachineSettings(cfgU, { machine: "pcO", interval: "120" });
    assert.deepEqual([setO.machine, setO.interval, setO.pending, typeof setO.updatedAt], ["pcO", 120, true, "string"]);
    const encO = fs.readFileSync(settingsFile("pcO"));
    assert.equal(encO.subarray(0, 4).toString(), "TNS1", "설정이 암호화되지 않음");
    assert.ok(!fs.existsSync(path.join(S, "machines", "pcO", "settings.json")), "평문 설정이 있음");
    assert.deepEqual(await setMachineSettings(cfgU, { machine: "pcO", interval: 120 }), setO);
    assert.ok(fs.readFileSync(settingsFile("pcO")).equals(encO), "같은 값인데 다시 씀");
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), setO);
    assert.equal((await listMachines(cfgU)).find((m) => m.machine === "pcO").interval, 120);

    // 다른 PC(pcO)가 이 PC(pcU)의 간격을 적어 두면, 이 PC는 다음에 맞출 때 받아 쓰고 받아 썼다고 적는다
    const forU = await setMachineSettings(cfgO, { machine: "pcU", interval: 240 });
    assert.equal(forU.pending, true);
    assert.equal(loadConfig().interval, 60, "맞추기 전에 바뀜");
    const applied = await syncSettings();
    assert.deepEqual([applied.action, applied.interval, applied.previous], ["applied", 240, 60]);
    assert.equal(loadConfig().interval, 240);
    assert.equal(loadConfig().intervalAt, forU.updatedAt, "받아 쓴 설정의 시각을 적지 않음");
    assert.deepEqual(await getMachineSettings(cfgO, "pcU"), { ...forU, pending: false });
    assert.deepEqual(await getMachineSettings(loadConfig(), "pcU"), { machine: "pcU", interval: 240, pending: false, updatedAt: forU.updatedAt });
    assert.equal((await syncSettings()).action, "none", "이미 받아 쓴 설정을 또 받아 씀");

    // 이 PC에서 직접 바꾸면 저장소에도 적는다 (다른 PC에서 보면 pending 아님)
    assert.equal((await setIntervalMinutes(30)).interval, 30);
    const mine = await getMachineSettings(cfgO, "pcU");
    assert.deepEqual([mine.interval, mine.pending, mine.updatedAt], [30, false, loadConfig().intervalAt]);
    assert.ok(mine.updatedAt > forU.updatedAt, "직접 바꾼 시각이 받아 쓴 설정보다 앞섬");

    // 엇갈림 1: 다른 PC가 적은 값을 아직 받아 쓰기 전에 이 PC에서 직접 바꾸면, 방금 바꾼 이 PC의 값을 따른다
    await setMachineSettings(cfgO, { machine: "pcU", interval: 360 });
    await setIntervalMinutes("45");
    assert.equal(loadConfig().interval, 45);
    const after1 = await getMachineSettings(cfgO, "pcU");
    assert.deepEqual([after1.interval, after1.pending], [45, false]);
    assert.equal((await syncSettings()).action, "none");
    assert.equal(loadConfig().interval, 45, "직접 바꾼 값을 그 전의 요청이 덮어씀");

    // 엇갈림 2: 이 PC에서 바꾼 것을 저장소에 적지 못했다 (saveInterval 만). 다음에 맞출 때 이 PC 쪽이 더 새로우니 그때 적는다
    saveInterval(90);
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 45);
    assert.equal((await syncSettings()).action, "recorded");
    assert.deepEqual([(await getMachineSettings(cfgO, "pcU")).interval, loadConfig().interval], [90, 90]);
    // 엇갈림 3: 그 뒤에 다른 PC가 바꾼 것은 더 새로우니 이 PC가 받아 쓴다 (0 = 끄기도)
    await setMachineSettings(cfgO, { machine: "pcU", interval: 0 });
    assert.equal((await syncSettings()).action, "applied");
    assert.equal(loadConfig().interval, 0, "간격 0(끄기)을 받아 쓰지 않음");
    ok("PC마다의 백업 설정: 다른 PC의 간격은 암호화해 저장소에 (pending), 받아 쓰면 pending 아님, 이 PC에서 바꾸면 저장소에도, 더 새로운 쪽을 따름");

    // 깨진 설정 파일 (암호화되지 않은 가짜, 먼 미래 시각): 받아 쓰지 않는다. 이 PC의 설정을 다시 적는다
    fs.writeFileSync(settingsFile("pcU"), Buffer.from(JSON.stringify({ v: 1, interval: 1440, updatedAt: "2099-01-01T00:00:00.000Z", applied: null })));
    assert.equal((await syncSettings()).action, "recorded");
    assert.equal(loadConfig().interval, 0, "깨진 파일의 값을 받아 씀");
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 0);
    // 다른 PC의 깨진 설정: 목록·보기에는 모름(null), 다시 적을 수 있다
    fs.writeFileSync(settingsFile("pcO"), Buffer.from("TNS1 깨진 파일"));
    assert.equal((await listMachines(cfgU)).find((m) => m.machine === "pcO").interval, null);
    assert.deepEqual(await getMachineSettings(cfgU, "pcO"), { machine: "pcO", interval: null, pending: false, updatedAt: null });
    assert.equal((await setMachineSettings(cfgU, { machine: "pcO", interval: 15 })).interval, 15);
    // 이 PC의 설정 자리가 파일이 아니라 폴더라 쓰기가 실패해도: 맞추기는 던지지 않고(기록만) 올리기는 그대로 된다
    fs.rmSync(settingsFile("pcU"), { force: true });
    fs.mkdirSync(settingsFile("pcU"));
    proj("u1", "다음 턴");
    const logFile = path.join(H, "logs", "upload.log");
    const logBefore = fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").length : 0;
    assert.equal(await syncSettings(), null);
    const upRes = await uploadNow(loadConfig(), { sessionId: "u1" });
    assert.equal(upRes.results.find((x) => x.sessionId === "u1").result.status, "uploaded", "설정을 못 써서 올리기가 멈춤");
    assert.match(fs.readFileSync(logFile, "utf8").slice(logBefore), /이 PC의 백업 설정을 확인하지 못함 \(올리기는 그대로 함\)/);
    fs.rmSync(settingsFile("pcU"), { recursive: true, force: true });
    // 저장소가 이상한 동안(키 표식을 못 읽음): 맞추기는 던지지 않고, 직접 바꾼 간격은 이 PC에 그대로 남는다
    const marker = path.join(S, "tensei-key.json");
    const markerBuf = fs.readFileSync(marker);
    fs.writeFileSync(marker, "{ 깨진 표식");
    try {
      assert.equal(await syncSettings(), null);
      assert.equal((await setIntervalMinutes(60)).interval, 60);
      assert.equal(loadConfig().interval, 60);
    } finally {
      fs.writeFileSync(marker, markerBuf);
    }
    // 저장소가 돌아오면 이 PC 쪽이 더 새로워 그때 적힌다
    assert.equal((await syncSettings()).action, "recorded");
    assert.equal((await getMachineSettings(cfgO, "pcU")).interval, 60);
    ok("설정 파일이 없거나 깨졌거나 저장소를 읽지 못해도: 던지지 않고 기록만, 올리기는 그대로, 목록에는 모름(null), 나중에 이 PC 값을 적음");

    // 키를 바꿔도(rekey) 설정은 새 키·새 위치로 함께 옮긴다
    await rekey(loadConfig());
    const rk = loadConfig();
    assert.equal((await getMachineSettings(rk, "pcO")).interval, 15);
    assert.equal((await getMachineSettings({ ...rk, machine: "pcO" }, "pcU")).interval, 60);
    assert.ok(!fs.existsSync(settingsFile("pcO")), "예전 위치에 설정이 남음");
    ok("키 교체: PC마다의 설정도 새 키로 옮김");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "queue", "uploads", "schedule.json"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
});
