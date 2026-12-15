import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import { accountInfo, changeToken, tokenSource } from "../../lib/stores.mjs";
import { startMockForge } from "../mock-forge.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 토큰 바꾸기 (대시보드 POST /api/token) ----------
// 가짜 GitHub/GitLab(test/mock-forge.mjs)과 임시 HOME(test/helpers/unit-env.mjs) 에서만. 진짜 저장소·토큰은 쓰지 않는다.

test("토큰 바꾸기 (대시보드 POST /api/token)", async () => {
  const forge = await startMockForge();
  const tokensFile = path.join(process.env.TENSEI_HOME, "tokens.json");
  const envKeys = ["TENSEI_GITHUB_API", "TENSEI_GITLAB_API", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  // 오류가 던져지는지, 그 코드와 값, 그리고 문구·값 어디에도 토큰이 없는지
  const rejects = async (p, code, secret) => {
    let err;
    try {
      await p;
    } catch (e) {
      err = e;
    }
    assert.ok(err, `${code} 가 나야 하는데 통과함`);
    assert.equal(err.code, code, err.message);
    if (secret) assert.ok(!JSON.stringify({ m: err.message, p: err.params, msg: err.msg }).includes(secret), "오류에 토큰이 들어감");
    return err;
  };
  try {
    for (const k of envKeys) delete process.env[k];
    Object.assign(process.env, { TENSEI_GITHUB_API: `${forge.base}/gh`, TENSEI_GITLAB_API: `${forge.base}/gl/api/v4`, TENSEI_GITHUB_TOKEN: "gh-env-dedicated", GITLAB_TOKEN: "gl-env-token" });
    forge.repos.set("me/tensei-sessions", { private: true, files: new Map(), head: null });
    const gh = { backend: "github", machine: "pcA", repo: "me/tensei-sessions" };
    const gl = { backend: "gitlab", machine: "pcA", repo: "me/tensei-sessions" };

    // 요청 형식: 저장소 종류, 빈 토큰, 헤더에 넣을 수 없는 값 (네트워크 없이 거절)
    const before = forge.stats.requests;
    await rejects(changeToken(gh, { backend: "folder", token: "gh-other-token" }), "BACKEND_INVALID");
    await rejects(changeToken(gh, { token: "gh-other-token" }), "BACKEND_INVALID");
    for (const bad of [undefined, "", "   ", 42]) await rejects(changeToken(gh, { backend: "github", token: bad }), "TOKEN_EMPTY");
    for (const bad of ["short", "gh other token", "gh-other\ntoken", "토큰토큰토큰토큰", "x".repeat(1025)]) await rejects(changeToken(gh, { backend: "github", token: bad }), "TOKEN_INVALID", bad.trim());
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-other-token", host: "gitlab.com@evil.example" }), "GITLAB_HOST_INVALID");
    assert.equal(forge.stats.requests, before, "형식이 틀린 토큰을 GitHub/GitLab 에 보냄");

    // GitHub: 틀린 토큰(401), 읽기만 되는 토큰, 저장소가 안 보이는 토큰은 저장하지 않는다
    const bad = await rejects(changeToken(gh, { backend: "github", token: "gh-wrong-token" }), "TOKEN_INVALID", "gh-wrong-token");
    assert.deepEqual(bad.params, { backend: "github", status: 401 });
    const nw = await rejects(changeToken(gh, { backend: "github", token: "gh-read-token" }), "TOKEN_NO_WRITE", "gh-read-token");
    assert.deepEqual(nw.params, { backend: "github", repo: "me/tensei-sessions" });
    await rejects(changeToken({ ...gh, repo: "me/missing" }, { backend: "github", token: "gh-other-token" }), "TOKEN_NO_WRITE");
    assert.ok(!fs.existsSync(tokensFile), "확인에 실패했는데 저장함");
    assert.deepEqual(tokenSource("github"), { source: "TENSEI_GITHUB_TOKEN", dedicated: true, saved: false, last4: "ated" });

    // 쓸 수 있는 토큰: 저장하고, 환경 변수(TENSEI_GITHUB_TOKEN 까지)보다 먼저 쓴다. 응답에는 끝 4글자만.
    const r = await changeToken(gh, { backend: "github", token: "  gh-other-token  " });
    assert.equal(r.user.login, "other");
    assert.equal(r.same, true);
    assert.deepEqual(r.token, { source: "tensei", dedicated: true, saved: true, last4: "oken" });
    assert.deepEqual(tokenSource("github"), { source: "tensei", dedicated: true, saved: true, last4: "oken" });
    assert.deepEqual((await accountInfo(gh, { timeoutMs: 3000 })).login, "other", "저장한 토큰으로 계정을 묻지 않음");
    const file = JSON.parse(fs.readFileSync(tokensFile, "utf8"));
    assert.deepEqual(Object.keys(file), ["github"]);
    assert.equal(file.github.token, "gh-other-token", "앞뒤 공백을 지우지 않음");
    if (process.platform !== "win32") assert.equal(fs.statSync(tokensFile).mode & 0o777, 0o600, "토큰 파일을 다른 사용자가 읽을 수 있음");
    assert.ok(!fs.readdirSync(process.env.TENSEI_HOME).some((f) => f.includes(".tmp-")), "임시 파일이 남음");

    // 설정한 저장소와 다른 곳(여기선 GitLab)의 토큰은 누구인지만 확인하고 저장한다. 저장소 종류·서버마다 따로 둔다.
    const other = await changeToken(gh, { backend: "gitlab", token: "gl-read-token" });
    assert.equal(other.same, false);
    assert.equal(tokenSource("gitlab").source, "tensei");
    assert.equal(tokenSource("gitlab", "corp.example").source, null, "gitlab.com 에 저장한 토큰을 다른 서버에 씀");
    assert.equal(tokenSource("github").last4, "oken", "다른 저장소 종류의 토큰을 덮어씀");
    await changeToken(gh, { backend: "gitlab", token: "gl-other-token", host: "Corp.Example" });
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(tokensFile, "utf8"))).sort(), ["github", "gitlab:corp.example", "gitlab:gitlab.com"]);
    assert.equal(tokenSource("gitlab", "corp.example").source, "tensei");

    // GitLab 저장소: 권한 수준(Developer 이상)과 토큰 범위(api)가 있어야 저장한다. 실패하면 저장한 토큰은 그대로다.
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-read-token" }), "TOKEN_NO_WRITE", "gl-read-token");
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-readscope-token" }), "TOKEN_NO_WRITE", "gl-readscope-token");
    await rejects(changeToken(gl, { backend: "gitlab", token: "gl-wrong-token" }), "TOKEN_INVALID", "gl-wrong-token");
    assert.equal(JSON.parse(fs.readFileSync(tokensFile, "utf8"))["gitlab:gitlab.com"].token, "gl-read-token", "실패했는데 저장한 토큰이 바뀜");
    const g = await changeToken(gl, { backend: "gitlab", token: "gl-other-token", host: "gitlab.com" });
    assert.deepEqual([g.same, g.user.username, g.token.last4], [true, "other", "oken"]);

    // GitHub/GitLab 에 닿지 않으면 네트워크 오류. 저장한 토큰은 그대로다.
    const snapshot = fs.readFileSync(tokensFile, "utf8");
    process.env.TENSEI_GITHUB_API = "http://127.0.0.1:9";
    await rejects(changeToken(gh, { backend: "github", token: "gh-token-unreachable" }), "NETWORK_ERROR", "gh-token-unreachable");
    assert.equal(fs.readFileSync(tokensFile, "utf8"), snapshot);

    // 깨진 tokens.json 은 없는 것으로 (환경 변수로 돌아간다)
    fs.writeFileSync(tokensFile, "{not json");
    assert.equal(tokenSource("github").source, "TENSEI_GITHUB_TOKEN");
    fs.writeFileSync(tokensFile, JSON.stringify({ github: { token: "bad\ntoken-value" } }));
    assert.equal(tokenSource("github").source, "TENSEI_GITHUB_TOKEN", "헤더에 넣을 수 없는 저장 값을 씀");
  } finally {
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    fs.rmSync(tokensFile, { force: true });
    await forge.close();
  }
  ok("토큰 바꾸기: 형식·틀린 토큰·쓰기 권한 확인 뒤 저장(0600), 환경 변수보다 먼저, 저장소 종류·서버별, 응답·오류에 토큰 없음");
});
