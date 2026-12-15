import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { loadConfig, setup } from "../../lib/core.mjs";
import { WORKER_LOCK, acquireLock } from "../../lib/local.mjs";
import { changeStore, pendingEntries, queueLocalSessions } from "../../lib/uploader.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 저장소 바꾸기 (POST /api/store → uploader.changeStore) ----------
// 임시 HOME(test/helpers/unit-env.mjs)과 임시 폴더 저장소에서만. 업로드 프로세스는 띄우지 않는다 (startAutoBackup 은 부르지 않음).
test("저장소 바꾸기 (POST /api/store → uploader.changeStore)", async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-store-"));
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
  // 폴더 저장소 안의 파일과 내용 (예전 저장소가 그대로인지 보려고)
  const snap = (dir) =>
    JSON.stringify(
      fs.readdirSync(dir, { recursive: true })
        .map((f) => String(f))
        .filter((f) => fs.statSync(path.join(dir, f)).isFile())
        .sort()
        .map((f) => [f, fs.readFileSync(path.join(dir, f)).toString("base64")]),
    );
  const keyFile = path.join(H, "key");
  const readKey = () => fs.readFileSync(keyFile, "utf8").trim();
  const configFile = path.join(H, "config.json");
  const queueNames = () => (fs.existsSync(path.join(H, "queue")) ? fs.readdirSync(path.join(H, "queue")).filter((f) => f.endsWith(".json")).sort() : []);
  try {
    for (const k of envKeys) delete process.env[k];
    process.env.TENSEI_CLAUDE_HOME = path.join(T, ".claude");
    const storeA = path.join(T, "storeA"), storeB = path.join(T, "storeB");

    // 설정하기 전에는 바꿀 저장소가 없다
    await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "NOT_CONFIGURED");

    await setup({ machine: "pcU", backend: "folder", store: storeA });
    fs.writeFileSync(configFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(configFile, "utf8")), interval: 30, lang: "en" }));
    const keyA = readKey();
    // 대화 기록: 두 폴더에 세 세션, 그 가운데 하나(dup)는 두 폴더에 (더 최근 것을 올린다). 세션 ID 형식이 아닌 이름은 뺀다.
    const proj = (d, id, text, mtime) => {
      const f = path.join(T, ".claude", "projects", d, `${id}.jsonl`);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify({ type: "user", message: { role: "user", content: text }, cwd: "C:\\work" }) + "\n");
      if (mtime) fs.utimesSync(f, mtime, mtime);
      return f;
    };
    proj("C--work", "u1", "하나");
    proj("C--work", "dup", "예전 것", new Date(Date.now() - 3600 * 1000));
    const newer = proj("D--other", "dup", "최근 것");
    proj("D--other", "u2", "둘");
    fs.writeFileSync(path.join(T, ".claude", "projects", "D--other", "bad name.jsonl"), "{}\n");
    fs.writeFileSync(path.join(T, ".claude", "projects", "stray.txt"), "폴더가 아님");
    const beforeA = snap(storeA);
    const cfgBefore = fs.readFileSync(configFile, "utf8");

    // 요청 형식·환경 변수 (아무것도 바꾸지 않는다)
    await rejects(changeStore(loadConfig(), null), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), {}), "BACKEND_INVALID");
    await rejects(changeStore(loadConfig(), { backend: "dropbox", store: storeB }), "BACKEND_INVALID");
    await rejects(changeStore(loadConfig(), { backend: "folder", store: 42 }), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), { backend: "github", repo: ["x"] }), "BAD_REQUEST");
    await rejects(changeStore(loadConfig(), { backend: "folder" }), "FOLDER_REQUIRED");
    await rejects(changeStore(loadConfig(), { backend: "gitlab", repo: "me/x", host: "gitlab.com@evil.example" }), "GITLAB_HOST_INVALID");
    process.env.TENSEI_STORE = storeA;
    const envErr = await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "STORE_ENV");
    assert.deepEqual(envErr.params, { name: "TENSEI_STORE" });
    delete process.env.TENSEI_STORE;

    // 올리는 중(업로드 잠금)이면 기다리지 않고 BUSY
    const lock = await acquireLock(WORKER_LOCK);
    const t0 = Date.now();
    try {
      await rejects(changeStore(loadConfig(), { backend: "folder", store: storeB }), "BUSY");
    } finally {
      lock.release();
    }
    assert.ok(Date.now() - t0 < 3000, "업로드가 끝나기를 기다림");
    assert.equal(fs.readFileSync(configFile, "utf8"), cfgBefore, "거절했는데 설정이 바뀜");
    assert.equal(readKey(), keyA);
    assert.ok(!fs.existsSync(storeB), "거절했는데 새 저장소를 만듦");
    assert.deepEqual(queueNames(), []);

    // 바꾸기: 같은 컴퓨터 이름, 비어 있는 새 저장소라 새 키 (예전 키는 옆에 남김), 간격·언어 그대로, 대화 기록은 모두 대기열에
    const r = await changeStore(loadConfig(), { backend: "folder", store: storeB, machine: "ignored", key: "ignored-key" });
    assert.equal(r.machine, "pcU");
    assert.equal(r.encrypted, true);
    assert.equal(r.createdKey, true);
    assert.equal(r.queued, 3);
    const cfg = loadConfig();
    assert.deepEqual([cfg.machine, cfg.backend, cfg.store, cfg.interval, cfg.lang], ["pcU", "folder", path.resolve(storeB), 30, "en"]);
    assert.notEqual(cfg.key, keyA, "예전 저장소의 키를 그대로 씀");
    assert.notEqual(cfg.key, "ignored-key");
    const aside = fs.readdirSync(H).filter((f) => f.startsWith("key.unused-"));
    assert.equal(aside.length, 1, "예전 키를 남기지 않음");
    assert.equal(fs.readFileSync(path.join(H, aside[0]), "utf8").trim(), keyA);
    assert.ok(fs.existsSync(path.join(storeB, "tensei-key.json")), "새 저장소에 키 표식이 없음");
    assert.equal(snap(storeA), beforeA, "예전 저장소가 바뀜");
    assert.deepEqual(queueNames(), ["dup.json", "u1.json", "u2.json"]);
    const q = JSON.parse(fs.readFileSync(path.join(H, "queue", "dup.json"), "utf8"));
    assert.equal(q.transcriptPath, newer, "같은 세션의 예전 기록을 고름");
    assert.equal(q.want, undefined, "자동 백업 간격을 건너뛰라는 요청이 붙음");
    assert.deepEqual(pendingEntries(cfg).map((e) => e.sessionId).sort(), ["dup", "u1", "u2"]);

    // 같은 저장소로 다시: 그 저장소의 키를 그대로 쓴다 (새 키를 만들지 않는다)
    const k = cfg.key;
    const again = await changeStore(loadConfig(), { backend: "folder", store: storeB });
    assert.equal(again.createdKey, false);
    assert.equal(loadConfig().key, k);
    assert.equal(fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")).length, 1);

    // 다른 키를 쓰는 저장소(예전 저장소 A): 연결 코드가 필요하다고 멈추고, 아무것도 바꾸지 않는다
    const cfgB = fs.readFileSync(configFile, "utf8");
    const back = await rejects(changeStore(loadConfig(), { backend: "folder", store: storeA }), "CONNECT_CODE_REQUIRED");
    assert.deepEqual(back.params, { machines: [] });
    assert.equal(fs.readFileSync(configFile, "utf8"), cfgB);
    assert.equal(readKey(), k);
    assert.equal(snap(storeA), beforeA, "예전 저장소가 바뀜");

    // 대화 기록 폴더가 없으면 0개
    assert.equal(queueLocalSessions({ claudeHome: path.join(T, "none") }), 0);
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    for (const f of ["config.json", "key", "state.json", "queue"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
    for (const f of fs.existsSync(H) ? fs.readdirSync(H).filter((f) => f.startsWith("key.unused-")) : []) fs.rmSync(path.join(H, f), { force: true });
    fs.rmSync(T, { recursive: true, force: true });
  }
  ok("저장소 바꾸기: 같은 이름·새 키(예전 키 남김)·예전 저장소 그대로·대화 기록 모두 대기열, BUSY·형식·환경 변수·다른 키의 저장소는 거절");
});
