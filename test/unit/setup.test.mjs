import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { parseConnectCode, setup } from "../../lib/core.mjs";
import { folderStore } from "../../lib/stores.mjs";
import { startMockForge } from "../mock-forge.mjs";
import { setLang } from "../../lib/i18n.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 연결 과정의 예외 처리: 토큰 찾기·GitLab·동기화 폴더 ----------
// 가짜 GitLab(test/mock-forge.mjs), 임시 HOME, 임시 폴더에서만. gh/glab 은 실제로 실행하지 않는다 (tokenCli.run 을 바꿔 흉내).
test("연결 과정의 예외 처리: 토큰 찾기·GitLab·동기화 폴더", async () => {
  const S = await import("../../lib/stores.mjs");
  const { absoluteStore } = await import("../../lib/ui-server.mjs");
  const { folderPath } = await import("../../lib/core.mjs");
  const forge = await startMockForge();
  const H = process.env.TENSEI_HOME;
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-connect-"));
  const envKeys = ["TENSEI_GITHUB_API", "TENSEI_GITLAB_API", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN", "GITLAB_TOKEN", "GITLAB_HOST", "TENSEI_KEY"];
  const saved = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  const realRun = S.tokenCli.run, realRename = S.folderOps.rename;
  const net = await import("node:net");
  const require_net = () => net;
  const codeOf = (fn) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    assert.fail("오류가 나야 하는데 통과함");
  };
  const codeOfAsync = async (p) => {
    try {
      await (typeof p === "function" ? p() : p);
    } catch (e) {
      return e;
    }
    assert.fail("오류가 나야 하는데 통과함");
  };
  const cleanHome = () => {
    for (const f of ["config.json", "key", "key.prev", "key.pending", "state.json", "tokens.json"]) fs.rmSync(path.join(H, f), { recursive: true, force: true });
  };
  try {
    for (const k of envKeys) delete process.env[k];

    // 1. gh/glab 이 '설치 안 됨'(ENOENT)과 '로그인 안 됨'(실패·빈 출력)을 다른 코드·문구로
    const calls = [];
    S.tokenCli.run = (cli, args, opts) => {
      calls.push([cli, args, opts.cwd]);
      throw Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    };
    let e = await codeOfAsync(() => S.findToken("github"));
    assert.equal(e.code, "TOKEN_MISSING");
    assert.deepEqual(e.params, { backend: "github", cli: "missing" });
    assert.match(e.message, /gh 를 찾지 못했습니다/);
    assert.match(e.message, /TENSEI_GITHUB_TOKEN/);
    assert.match(e.message, /gh auth login/);
    assert.equal(calls[0][2], os.homedir(), "현재 폴더에서 gh 를 실행함");
    e = await codeOfAsync(() => S.findToken("gitlab"));
    assert.equal(e.code, "TOKEN_MISSING");
    assert.deepEqual(calls.at(-1)[1], ["auth", "token", "--hostname", "gitlab.com"], "glab 에 gitlab.com 을 정해 주지 않음");
    S.tokenCli.run = () => {
      throw Object.assign(new Error("Command failed"), { status: 1 });
    };
    e = await codeOfAsync(() => S.findToken("gitlab"));
    assert.equal(e.code, "TOKEN_CLI_NOT_LOGGED_IN");
    assert.equal(e.params.cli, "notLoggedIn");
    assert.match(e.message, /glab auth login --hostname gitlab\.com/);
    S.tokenCli.run = () => "  \n";
    assert.equal((await codeOfAsync(() => S.findToken("github"))).code, "TOKEN_CLI_NOT_LOGGED_IN", "빈 출력을 로그인으로 봄");
    setLang("en");
    assert.match((await codeOfAsync(() => S.findToken("github"))).message, /gh is installed but not logged in/);
    setLang("ko");
    assert.ok(S.TOKEN_MISSING_CODES.has("TOKEN_MISSING") && S.TOKEN_MISSING_CODES.has("TOKEN_CLI_NOT_LOGGED_IN") && S.TOKEN_MISSING_CODES.has("GITLAB_TOKEN_MISSING"));
    // 다른 서버면 glab 을 부르지 않는다. GITLAB_HOST 가 다른 서버면 GITLAB_TOKEN 을 gitlab.com 에 쓰지 않는다.
    calls.length = 0;
    S.tokenCli.run = (cli, args) => {
      calls.push(cli);
      return "cli-token-value";
    };
    assert.equal((await codeOfAsync(() => S.findToken("gitlab", "git.corp.example"))).code, "GITLAB_TOKEN_MISSING");
    assert.equal(calls.length, 0, "회사 서버에 glab(gitlab.com) 토큰을 씀");
    Object.assign(process.env, { GITLAB_TOKEN: "gl-corp-token", GITLAB_HOST: "https://git.corp.example/" });
    assert.equal(S.findToken("gitlab").source, "glab auth token --hostname gitlab.com", "다른 서버의 GITLAB_TOKEN 을 gitlab.com 에 씀");
    assert.equal(S.findToken("gitlab", "git.corp.example").source, "GITLAB_TOKEN");
    delete process.env.GITLAB_HOST;
    assert.equal(S.findToken("gitlab").source, "GITLAB_TOKEN");
    delete process.env.GITLAB_TOKEN;
    S.tokenCli.run = realRun;

    // 2. GITLAB_HOST 가 회사 서버인데 --host 없이 GitLab 을 고르면: gitlab.com 으로 보내지 않고 --host 를 알린다
    process.env.GITLAB_HOST = "gitlab.company.com";
    const before = forge.stats.requests;
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "me/x" }));
    assert.equal(e.code, "GITLAB_HOST_AMBIGUOUS");
    assert.match(e.message, /--host gitlab\.company\.com/);
    assert.equal(forge.stats.requests, before);
    delete process.env.GITLAB_HOST;

    // 3. 네트워크 오류 안내: 인증서(사내 CA) → NODE_EXTRA_CA_CERTS, 주소·연결 거부·시간 초과 → --host 와 VPN
    const tls = S.networkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "SELF_SIGNED_CERT_IN_CHAIN" } }), "https://git.corp.example/api/v4/user", "op.gitlabUser");
    assert.equal(tls.code, "NETWORK_ERROR");
    assert.match(tls.message, /NODE_EXTRA_CA_CERTS/);
    assert.match(tls.message, /git\.corp\.example/);
    const nf = S.networkError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } }), "https://gitlb.com/api/v4/user", "op.gitlabUser");
    assert.match(nf.message, /--host/);
    assert.match(nf.message, /VPN/);
    const to = S.networkError(Object.assign(new Error("aborted"), { name: "TimeoutError" }), "https://x.example/", "op.gitlabUser");
    assert.equal(to.params.detail, "timeout");
    const closed = await new Promise((res) => {
      const srv = require_net().createServer().listen(0, "127.0.0.1", () => {
        const { port } = /** @type {import("node:net").AddressInfo} */ (srv.address());
        srv.close(() => res(port));
      });
    });
    process.env.TENSEI_GITLAB_API = `http://127.0.0.1:${closed}/api/v4`;
    process.env.TENSEI_GITLAB_TOKEN = "gl-token";
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab" }));
    assert.equal(e.code, "NETWORK_ERROR");
    assert.match(e.message, /VPN/, "resolveRepo 의 연결 거부에 안내가 없음");

    // 4. 401/403: 어느 토큰(이름만)을 어느 서버에 보냈는지, 응답 본문은 붙이지 않음. 보호된 브랜치는 따로.
    const a401 = await codeOfAsync(S.fail(new Response('{"message":"401 Unauthorized"}', { status: 401 }), "op.gitlabProject", { source: "TENSEI_GITLAB_TOKEN", host: "gitlab.com" }));
    assert.equal(a401.code, "AUTH_FAILED");
    assert.deepEqual(a401.params, { status: 401, source: "TENSEI_GITLAB_TOKEN", host: "gitlab.com" });
    assert.ok(!a401.message.includes("Unauthorized"), "날 응답 본문이 붙음");
    assert.match(a401.message, /TENSEI_GITLAB_TOKEN/);
    const prot = await codeOfAsync(S.fail(new Response('{"message":"You are not allowed to push into this branch"}', { status: 403 }), "op.gitlabBatch"));
    assert.equal(prot.code, "BRANCH_PROTECTED");
    assert.match(prot.message, /Maintainer/);

    // 5. GitLab 프로젝트 만들기: 그룹이면 그 그룹(namespace_id)에, 없는 그룹이면 개인 네임스페이스에 만들지 않고 멈춤
    process.env.TENSEI_GITLAB_API = `${forge.base}/gl/api/v4`;
    forge.groups.add("mygroup");
    cleanHome();
    const r = await setup({ machine: "pcA", backend: "gitlab", repo: "mygroup/tensei-sessions" });
    assert.equal(r.created, true);
    assert.ok(forge.repos.has("mygroup/tensei-sessions"), "그룹 아래에 만들지 않음");
    assert.ok(!forge.repos.has("me/tensei-sessions"), "개인 네임스페이스에 만듦");
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "nogroup/tensei-sessions" }));
    assert.equal(e.code, "GITLAB_GROUP_CREATE");
    assert.ok(![...forge.repos.keys()].some((k) => k.endsWith("/tensei-sessions") && !k.startsWith("mygroup/")), "엉뚱한 곳에 프로젝트가 남음");
    // 틀린 토큰: 어느 토큰 이름인지 알리고 본문은 없음 (토큰 값은 어디에도 없음)
    process.env.TENSEI_GITLAB_TOKEN = "gl-wrong-token-1234";
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "mygroup/tensei-sessions" }));
    assert.equal(e.code, "AUTH_FAILED");
    assert.equal(e.params.source, "TENSEI_GITLAB_TOKEN");
    assert.ok(!JSON.stringify([e.message, e.params, e.msg]).includes("gl-wrong-token-1234"), "오류에 토큰 값이 들어감");
    // 읽기 범위(read_api)만 있는 토큰: 표식을 쓰기 전에 TOKEN_NO_WRITE
    process.env.TENSEI_GITLAB_TOKEN = "gl-readscope-token";
    forge.repos.set("other/tensei-sessions", { private: true, files: new Map(), head: null });
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "gitlab", repo: "other/tensei-sessions" }));
    assert.equal(e.code, "TOKEN_NO_WRITE");
    assert.equal(forge.repos.get("other/tensei-sessions").files.size, 0, "쓸 수 없는 토큰으로 표식을 쓰려 함");
    delete process.env.TENSEI_GITLAB_TOKEN;
    delete process.env.TENSEI_GITLAB_API;

    // 6. --host 정규화 (https://, 끝의 /), 잘못된 주소는 GITLAB_HOST_INVALID
    assert.equal(S.normalizeHost("https://GitLab.Company.com/"), "gitlab.company.com");
    assert.equal(S.normalizeHost("gitlab.company.com:8443"), "gitlab.company.com:8443");
    assert.equal(codeOf(() => S.normalizeHost("https://evil.example/@x")).code, "GITLAB_HOST_INVALID");

    // 7. 폴더 경로: 앞의 ~ 는 홈 폴더, 대시보드는 상대 경로를 받지 않음
    assert.equal(folderPath("~/Dropbox/tensei"), path.join(os.homedir(), "Dropbox", "tensei"));
    assert.equal(folderPath("~\\Dropbox\\tensei"), path.resolve(path.join(os.homedir(), "Dropbox\\tensei")));
    assert.equal(folderPath("~"), os.homedir());
    assert.equal(codeOf(() => absoluteStore({ store: "Dropbox/tensei" })).code, "FOLDER_PATH_RELATIVE");
    assert.deepEqual(absoluteStore({ store: "~/x" }), { store: "~/x" });
    assert.deepEqual(absoluteStore({ backend: "github" }), { backend: "github" });

    // 8. 폴더 저장소: 파일을 가리키면 FOLDER_NOT_DIR, 위 폴더가 없으면 만들지 않음, 동기화 프로그램이 잡고 있으면 다시 시도 후 FOLDER_BUSY
    const file = path.join(T, "notes.txt");
    fs.writeFileSync(file, "x");
    assert.equal((await codeOfAsync(folderStore({ store: file }).ensure())).code, "FOLDER_NOT_DIR");
    const deep = path.join(T, "unmounted", "nas", "tensei");
    assert.equal((await codeOfAsync(folderStore({ store: deep }).ensure())).code, "FOLDER_PARENT_MISSING");
    assert.ok(!fs.existsSync(path.join(T, "unmounted")), "끊긴 드라이브 자리에 로컬 폴더를 만듦");
    assert.equal((await codeOfAsync(folderStore({ store: deep }).ensure({ create: false }))).code, "FOLDER_NOT_FOUND");
    const B = path.join(T, "busy");
    const fb = folderStore({ store: B });
    assert.equal(await fb.ensure(), "created");
    assert.deepEqual(fs.readdirSync(B), [], "쓰기 확인 파일이 남음");
    let tries = 0;
    S.folderOps.rename = (a, b) => {
      if (++tries < 3) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      return realRename(a, b);
    };
    await fb.write("index.json", Buffer.from("{}"));
    assert.equal(tries, 3);
    assert.equal(fs.readFileSync(path.join(B, "index.json"), "utf8"), "{}");
    S.folderOps.rename = () => {
      throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
    };
    e = await codeOfAsync(fb.write("tensei-key.json", Buffer.from("{}")));
    assert.equal(e.code, "FOLDER_BUSY");
    assert.ok(!fs.readdirSync(B).some((n) => n.includes(".tmp-")), "임시 파일이 남음");
    S.folderOps.rename = realRename;

    // 9. 연결: 동기화가 아직 안 된 빈 폴더면 키·표식을 쓰지 않고 FOLDER_EMPTY_ON_JOIN (키 없는 연결 코드도)
    cleanHome();
    const P = path.join(T, "plain-src");
    await setup({ machine: "pcA", backend: "folder", store: P, encrypt: false });
    const plainCode = (await import("../../lib/core.mjs")).linkInfo().code;
    const E = path.join(T, "empty");
    fs.mkdirSync(E);
    cleanHome();
    const emptyLink = plainCode.replace(/[A-Za-z0-9_-]+$/, (s) => s); // 같은 코드
    const parsed = parseConnectCode(emptyLink);
    assert.equal(parsed.key ?? null, null, "키 없는 연결 코드여야 함");
    e = await codeOfAsync(setup({ machine: "pcB", store: E, connect: emptyLink }));
    assert.equal(e.code, "FOLDER_EMPTY_ON_JOIN");
    assert.deepEqual(fs.readdirSync(E), [], "빈 폴더에 무언가 씀");
    // 키 없는 연결 코드로 평문 폴더에 연결: 새 키를 만들지 않음 (pcA 가 평문 기록을 올린 뒤)
    fs.mkdirSync(path.join(P, "machines", "pcA"), { recursive: true });
    fs.writeFileSync(path.join(P, "machines", "pcA", "index.json"), JSON.stringify({ v: 1, machine: "pcA", sessions: {} }));
    cleanHome();
    const j = await setup({ machine: "pcB", store: P, connect: emptyLink });
    assert.equal(j.encrypted, false);
    assert.equal(j.createdKey, false);
    assert.ok(!fs.existsSync(path.join(P, "tensei-key.json")), "평문 폴더에 표식을 씀");

    // 10. 새로 만들기: tensei 와 상관없는 파일이 있는 폴더는 FOLDER_NOT_EMPTY (allowNonEmpty 로 넘길 수 있음, 점 파일은 무시)
    const D = path.join(T, "Dropbox");
    fs.mkdirSync(D);
    fs.writeFileSync(path.join(D, ".dropbox"), "");
    fs.writeFileSync(path.join(D, "desktop.ini"), "");
    cleanHome();
    await setup({ machine: "pcA", backend: "folder", store: D }); // 점 파일·desktop.ini 만 있으면 괜찮음
    const D2 = path.join(T, "Dropbox2");
    fs.mkdirSync(D2);
    fs.writeFileSync(path.join(D2, "report.docx"), "");
    cleanHome();
    e = await codeOfAsync(setup({ machine: "pcA", backend: "folder", store: D2 }));
    assert.equal(e.code, "FOLDER_NOT_EMPTY");
    assert.equal(e.params.suggest, path.join(D2, "tensei"));
    assert.deepEqual(fs.readdirSync(D2), ["report.docx"]);
    assert.equal((await setup({ machine: "pcA", backend: "folder", store: D2, allowNonEmpty: true })).createdKey, true);

    // 11. 새 키의 표식을 쓴 뒤 설정 저장이 실패하면 표식을 지운다 (어느 PC에도 없는 키로 막히지 않게)
    const R = path.join(T, "rollback");
    cleanHome();
    fs.mkdirSync(path.join(H, "config.json"), { recursive: true }); // 설정 파일을 쓸 수 없게
    e = await codeOfAsync(setup({ machine: "pcA", backend: "folder", store: R }));
    assert.ok(e);
    assert.ok(!fs.existsSync(path.join(R, "tensei-key.json")), "실패했는데 새 키의 표식이 남음");
    cleanHome();
    assert.equal((await setup({ machine: "pcA", backend: "folder", store: R })).createdKey, true, "다시 init 하면 막힘");
  } finally {
    S.tokenCli.run = realRun;
    S.folderOps.rename = realRename;
    for (const k of envKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
    cleanHome();
    setLang("ko");
    fs.rmSync(T, { recursive: true, force: true });
    await forge.close();
  }
  ok("연결 예외 처리: gh/glab 설치 안 됨·로그인 안 됨 구분, GITLAB_HOST, 인증서·주소 안내, 토큰 출처, 그룹 프로젝트, 쓰기 확인, ~ 경로, 폴더(파일·끊긴 드라이브·잠김·빈 폴더 연결·관계없는 파일·표식 되돌리기)");
});
