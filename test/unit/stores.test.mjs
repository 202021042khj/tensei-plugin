import "../helpers/unit-env.mjs";
// 저장소(lib/stores.mjs, lib/local.mjs): GitLab 서버 주소, 폴더 저장소의 키 바뀜·빈 폴더 치우기, 삭제 기록의 __proto__
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { cleanTomb, parseConnectCode } from "../../lib/core.mjs";
import { isStoreName } from "../../lib/local.mjs";
import { checkHost, folderStore, tokenSource } from "../../lib/stores.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- GitLab 서버 주소: 호스트 이름만, 낯선 서버에는 그 서버용 토큰만 ----------
test("GitLab 서버 주소: 호스트 이름만, 낯선 서버에는 그 서버용 토큰만", async () => {
  assert.equal(checkHost("gitlab.example.com:8443"), "gitlab.example.com:8443");
  assert.equal(checkHost(undefined), undefined);
  for (const bad of ["gitlab.com@evil.example", "evil.example/x?", "evil.example#", "https://gitlab.com", "a b", "-x.com", "evil.example\\x"]) {
    assert.throws(() => checkHost(bad), /GitLab 서버 주소가 올바르지 않습니다/, bad);
  }
  const code = (o) => "tensei-secret:v1:" + Buffer.from(JSON.stringify(o)).toString("base64url");
  assert.throws(() => parseConnectCode(code({ backend: "gitlab", repo: "a/b", host: "gitlab.com@evil.example", key: "k" })), /GitLab 서버 주소/);
  assert.equal(parseConnectCode(code({ backend: "gitlab", repo: "a/b", host: "GitLab.Corp.Example", key: "k" })).host, "gitlab.corp.example");

  const saved = { ...process.env };
  try {
    for (const k of ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"]) delete process.env[k];
    process.env.GITLAB_TOKEN = "gl-com";
    assert.equal(tokenSource("gitlab").source, "GITLAB_TOKEN");
    assert.equal(tokenSource("gitlab", "gitlab.com").source, "GITLAB_TOKEN");
    // 다른 서버에는 gitlab.com 용일 수 있는 GITLAB_TOKEN 을 보내지 않는다 (glab 로그인 토큰도 묻지 않는다)
    assert.equal(tokenSource("gitlab", "evil.example").source, null);
    process.env.GITLAB_HOST = "https://evil.example/";
    assert.equal(tokenSource("gitlab", "evil.example").source, "GITLAB_TOKEN");
    process.env.TENSEI_GITLAB_TOKEN = "dedicated";
    assert.deepEqual(tokenSource("gitlab", "other.example"), { source: "TENSEI_GITLAB_TOKEN", dedicated: true, saved: false, last4: "ated" });
    process.env.TENSEI_GITLAB_TOKEN = "short";
    assert.equal(tokenSource("gitlab", "other.example").last4, null, "짧은 토큰은 끝 4글자도 보이지 않음");
  } finally {
    for (const k of ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  ok("GitLab 서버 주소는 호스트 이름만 받고, gitlab.com 이 아닌 서버에는 그 서버용 토큰만");
});

// ---------- 폴더 저장소: 키가 바뀌었으면 쓰기 전에 멈추고, 이미 쓴 것은 지운다 ----------
test("폴더 저장소: 키가 바뀌었으면 쓰기 전에 멈추고, 이미 쓴 것은 지운다", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-"));
  try {
    const s = folderStore({ store: dir });
    let changed = false;
    const keyChanged = () => Object.assign(new Error("키가 바뀌었습니다"), { code: "KEY_CHANGED" });
    const b = s.batch({ beforeCommit: async () => { if (changed) throw keyChanged(); } });
    await b.put("machines/pcA/sessions/s1/0000.br.enc", Buffer.from("a"));
    await b.put("machines/pcA/sessions/s1/0001.br.enc", Buffer.from("b"));
    changed = true; // 다른 PC가 키를 바꿨다
    await assert.rejects(b.put("machines/pcA/index.json.enc", Buffer.from("i")), /키가 바뀌었습니다/);
    assert.deepEqual(await s.listAll("machines"), [], "키가 바뀐 뒤에 이 묶음이 쓴 파일이 남음");
    // commit 때 바뀐 것을 알아도 마찬가지
    changed = false;
    const b2 = s.batch({ beforeCommit: async () => { if (changed) throw keyChanged(); } });
    await b2.put("machines/pcA/index.json.enc", Buffer.from("i"));
    changed = true;
    await assert.rejects(b2.commit(), /키가 바뀌었습니다/);
    assert.deepEqual(await s.listAll("machines"), []);
    // 다른 오류로 멈추면 지우지 않는다 (이어서 올릴 때 다시 쓴다)
    const b3 = s.batch({ beforeCommit: async () => { if (changed) throw new Error("표식을 읽지 못했습니다"); } });
    changed = false;
    await b3.put("machines/pcA/sessions/s1/0000.br.enc", Buffer.from("a"));
    changed = true;
    await assert.rejects(b3.commit(), /표식/);
    assert.equal((await s.listAll("machines")).length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ok("폴더 저장소: 파일마다 쓰기 전에 키 표식 확인, 키가 바뀌었으면 이 묶음이 쓴 파일을 지움");
});

// ---------- 저장소의 삭제 기록에 든 __proto__ 등은 버리고, Object.prototype 을 건드리지 않는다 ----------
test("저장소의 삭제 기록에 든 __proto__ 등은 버리고, Object.prototype 을 건드리지 않는다", async () => {
  for (const v of ["pcA", "s-1_x.y", "0f8e2c1a-1234"]) assert.ok(isStoreName(v), v);
  for (const v of ["", ".", "..", "__proto__", "constructor", "prototype", "a/b", "a b", "a:b", 42, null]) assert.ok(!isStoreName(v), String(v));
  const planted = JSON.parse('{"v":1,"sessions":{"__proto__":{"polluted":"yes","NODE_OPTIONS":"--require=x"},"pcA":{"__proto__":"x","s1":"2026-12-10T00:00:00Z","constructor":"y"}},"machines":{"__proto__":"z","prototype":"w","pcB":"2026-12-10T00:00:00Z"}}');
  const t = cleanTomb(planted);
  assert.equal({}.polluted, undefined, "Object.prototype 이 바뀜");
  assert.equal({}.NODE_OPTIONS, undefined, "Object.prototype 이 바뀜");
  assert.deepEqual(Object.keys(t.sessions), ["pcA"]);
  assert.deepEqual(Object.keys(t.sessions.pcA), ["s1"]);
  assert.deepEqual(Object.keys(t.machines), ["pcB"]);
  assert.equal(JSON.stringify(t), '{"v":1,"sessions":{"pcA":{"s1":"2026-12-10T00:00:00Z"}},"machines":{"pcB":"2026-12-10T00:00:00Z"}}');
  ok("삭제 기록: __proto__·constructor·prototype 이름은 버리고 프로토타입 오염 없음");
});

// ---------- 폴더 저장소: 지운 뒤 빈 폴더는 저장소 폴더까지 치운다 (저장소 폴더 자체와 다른 파일은 그대로) ----------
test("폴더 저장소: 지운 뒤 빈 폴더는 저장소 폴더까지 치운다", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-rm-"));
  try {
    const s = folderStore({ store: dir });
    await s.writeBatch([{ path: "machines/pcA/sessions/s1/0000.br.enc", buf: Buffer.from("a") }, { path: "machines/pcA/index.json.enc", buf: Buffer.from("i") }]);
    await s.remove("machines/pcA/sessions/s1/0000.br.enc");
    assert.ok(!fs.existsSync(path.join(dir, "machines", "pcA", "sessions")), "빈 세션 폴더가 남음");
    assert.ok(fs.existsSync(path.join(dir, "machines", "pcA", "index.json.enc")));
    await s.remove("machines/pcA/index.json.enc");
    assert.ok(!fs.existsSync(path.join(dir, "machines")) && fs.existsSync(dir), "저장소 폴더까지 지움 또는 빈 폴더가 남음");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  ok("폴더 저장소: 지운 뒤 비게 된 폴더도 치움 (저장소 폴더는 그대로)");
});
