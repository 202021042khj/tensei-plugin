// 두 컴퓨터(pcA, pcB)를 흉내 내, folder / GitHub / GitLab 세 저장소에서 같은 시나리오를 확인한다.
// GitHub·GitLab 은 test/mock-forge.mjs 의 가짜 API 를 쓴다. 실행: node test/e2e.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockForge } from "./mock-forge.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const forge = await startMockForge();
const line = (o) => JSON.stringify(o) + "\n";
const cwdA = "C:\\work\\proj";
const cwdB = "D:\\home\\proj";
const ok = (msg) => console.log(`  ✓ ${msg}`);

// stdout 과 stderr 를 함께 돌려준다.
function shAll(script, args, env, input) {
  return new Promise((resolve, reject) => {
    const p = execFile(process.execPath, [path.join(root, "bin", script), ...args], { env, encoding: "utf8", maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${script} ${args.join(" ")} 실패: ${stderr || err.message}`));
      else resolve({ stdout, stderr });
    });
    p.stdin.end(input ?? "");
  });
}
const sh = async (...a) => (await shAll(...a)).stdout;

// 테스트용 PC 환경. 실제 사용자의 키·토큰·저장소 설정이 섞이지 않게 tensei 관련 변수를 모두 지운다.
function makeEnv(T, m, extra = {}) {
  const e = { ...process.env, TENSEI_HOME: path.join(T, m, ".tensei"), TENSEI_CLAUDE_HOME: path.join(T, m, ".claude"), TENSEI_GITHUB_API: `${forge.base}/gh`, TENSEI_GITLAB_API: `${forge.base}/gl/api/v4`, GITHUB_TOKEN: "gh-token", GITLAB_TOKEN: "gl-token" };
  for (const k of ["TENSEI_KEY", "TENSEI_MACHINE", "TENSEI_STORE", "TENSEI_BACKEND", "TENSEI_REPO", "TENSEI_CONNECT", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GH_TOKEN"]) delete e[k];
  return { ...e, ...extra };
}

// Stop 훅 출력에서 업로드 알림 한 줄을 꺼낸다.
function uploadNotice(stdout) {
  const msg = JSON.parse(stdout).systemMessage;
  assert.ok(msg && !msg.includes("\n"), "알림은 한 줄이어야 함");
  return msg;
}

// 연결 코드 안의 값 (테스트에서 키를 비교하려고 푼다).
function decodeCode(code) {
  assert.match(code ?? "", /^tensei-secret:v1:[A-Za-z0-9_-]+$/);
  return JSON.parse(Buffer.from(code.slice("tensei-secret:v1:".length), "base64url").toString("utf8"));
}
const codeLine = (out) => out.split("\n").find((l) => l.startsWith("tensei-secret:v1:"));

// 0.1 PC용 평문 바통 자리표시인지. 컴퓨터 이름이 들어 있으면 안 된다.
function assertStub(buf) {
  const b = JSON.parse(buf.toString("utf8"));
  assert.equal(b.stub, true, "평문 바통이 자리표시가 아님");
  assert.ok(!/pc[A-Z]/.test(buf.toString("utf8")), "자리표시에 컴퓨터 이름이 있음");
  return b;
}

// 저장소 안의 파일을 그대로 (경로 → 내용). 암호화·정리 여부를 확인할 때 쓴다.
function storeAccess(backend, store) {
  const repo = () => forge.repos.get("me/tensei-sessions");
  const files = () =>
    backend === "folder"
      ? new Map(
          fs.readdirSync(store, { recursive: true })
            .map((f) => f.replaceAll("\\", "/"))
            .filter((f) => fs.statSync(path.join(store, f)).isFile())
            .map((f) => [f, fs.readFileSync(path.join(store, f))]),
        )
      : new Map(repo().files);
  const write = (k, buf) => {
    if (backend !== "folder") return repo().files.set(k, buf);
    fs.mkdirSync(path.dirname(path.join(store, k)), { recursive: true });
    fs.writeFileSync(path.join(store, k), buf);
  };
  const remove = (k) => (backend === "folder" ? fs.rmSync(path.join(store, k), { force: true }) : repo().files.delete(k));
  const snapshot = () => JSON.stringify([...files()].map(([k, v]) => [k, crypto.createHash("sha256").update(v).digest("hex")]).sort());
  return { files, write, remove, snapshot };
}

async function scenario(backend) {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-${backend}-`));
  const store = path.join(T, "shared");
  const env = (m, extra) => makeEnv(T, m, extra);
  // B 는 tensei 전용 토큰 변수를 쓰고, 일반 변수에는 틀린 값을 넣어 우선순위를 확인한다.
  const dedicatedVar = backend === "github" ? "TENSEI_GITHUB_TOKEN" : "TENSEI_GITLAB_TOKEN";
  const A = env("A");
  const B = env("B", backend === "github" ? { TENSEI_GITHUB_TOKEN: "gh-token", GITHUB_TOKEN: "bad" } : backend === "gitlab" ? { TENSEI_GITLAB_TOKEN: "gl-token", GITLAB_TOKEN: "bad" } : {});
  const run = (E, ...args) => sh("tensei.mjs", args, E);
  const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], E, JSON.stringify(input));
  const raw = storeAccess(backend, store);
  forge.stats.messages.length = 0;
  console.log(`\n[${backend}]`);

  // 설정: A 가 저장소를 만들고 (폴더도 기본 암호화), link 로 나온 연결 코드로 B 를 연결
  const storeArgs = backend === "folder" ? ["--store", store] : [];
  const initArgs = backend === "folder" ? ["--backend", "folder", ...storeArgs] : ["--backend", backend, "--repo", "tensei-sessions"];
  assert.match(await run(A, "init", "--machine", "pcA", ...initArgs), /설정 완료: .*암호화 켜짐/);
  if (backend !== "folder") assert.equal(forge.repos.get("me/tensei-sessions")?.private, true);
  const linkOut = await run(A, "link");
  assert.ok(!linkOut.includes("--key"), "link 출력에 --key 가 있음");
  const code = codeLine(linkOut);
  const key = decodeCode(code).key;
  assert.ok(key, "연결 코드에 키가 없음");
  const joinCmd = linkOut.match(/그 PC에서 실행:\s+(.+)/)[1];
  assert.match(joinCmd, /^tensei join --machine <다른-PC-이름>/);
  assert.ok(!joinCmd.includes(key));
  assert.match(linkOut, /\[비밀\] 연결 코드/);

  // 연결 코드는 명령 인자가 아니라 stdin(숨김 입력)으로 받는다.
  const joinArgs = ["join", "--machine", "pcB", ...storeArgs];
  // 터미널 폭 때문에 줄이 나뉘어 복사된 코드도 이어 붙여 받는다 (gitlab 은 한 줄 그대로).
  const pasted = backend === "gitlab" ? code + "\n" : code.match(/.{1,60}/g).join("\r\n") + "\r\n";
  const joined = await shAll("tensei.mjs", joinArgs, B, pasted);
  assert.match(joined.stdout, /설정 완료: pcB .*암호화 켜짐/);
  assert.ok(!joinArgs.join(" ").includes(key));
  assert.ok(!joined.stdout.includes(key) && !joined.stderr.includes(key), "join 출력에 키가 보임");
  await assert.rejects(run(B, "join", "--machine", "pcB", ...storeArgs, code), /명령 인자로 넣지 마세요/);
  ok("init + link + join: 연결 코드는 stdin 으로만 (줄이 나뉘어도 됨), 키가 명령 인자·출력에 없음");

  // 예전 방식 --key 도 되지만, 셸 기록에 남는다고 경고한다.
  const legacyArgs = backend === "folder" ? ["--backend", "folder", ...storeArgs] : ["--backend", backend, "--repo", "me/tensei-sessions"];
  const legacy = await shAll("tensei.mjs", ["init", "--machine", "pcD", ...legacyArgs, "--key", key], env("D"));
  assert.match(legacy.stdout, /설정 완료: pcD/);
  assert.match(legacy.stderr, /셸 기록/);
  ok("예전 init --key 연결도 되지만 셸 기록 경고");

  if (backend !== "folder") {
    assert.match(JSON.parse(await run(A, "status")).token, /^(GITHUB|GITLAB)_TOKEN \(.*TENSEI_(GITHUB|GITLAB)_TOKEN/);
    assert.equal(JSON.parse(await run(B, "status")).token, dedicatedVar);
    ok(`토큰: ${dedicatedVar} 가 가장 먼저 쓰이고, status 에 출처만 표시`);
  }

  // A 에서 대화
  const tr = path.join(T, "A", ".claude", "projects", "C--work-proj", "s1.jsonl");
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr,
    line({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" }, cwd: cwdA }) +
    line({ type: "user", message: { role: "user", content: "히어로 영상 자동재생으로 바꿔줘" }, cwd: cwdA, sessionId: "s1" }) +
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${cwdA}\\src\\Hero.tsx 를 고쳤습니다. C:/work/proj/README.md 도.` }] }, cwd: cwdA }));
  const inA = { session_id: "s1", transcript_path: tr, cwd: cwdA, hook_event_name: "Stop" };
  const label = backend === "folder" ? store : backend === "github" ? "github.com/me/tensei-sessions" : `${new URL(forge.base).host}/me/tensei-sessions`;
  // 올린 턴에는 한 줄 알림 (저장소 이름·메시지 수), 키·토큰은 없어야 함
  const notice = uploadNotice(await hook(A, "stop", inA));
  assert.equal(notice, `✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 (${label} · 메시지 3개)`);
  for (const secret of [key, "gh-token", "gl-token"]) assert.ok(!notice.includes(secret), "알림에 키·토큰이 들어 있음");
  const reqBefore = forge.stats.requests;
  assert.equal(await hook(A, "stop", inA), "", "변경 없는 턴에 알림을 냄");
  if (backend !== "folder") assert.equal(forge.stats.requests, reqBefore, "변경 없는 턴에 네트워크를 썼음");
  ok("턴 백업 + 올렸다는 한 줄 알림, 변경 없는 턴은 네트워크·알림 없이 건너뜀");

  // 저장소에는 암호문만 (바통 포함, 폴더도 기본 암호화). 키 표식에도 키는 없다.
  for (const [k, v] of raw.files()) {
    if (k === "tensei-key.json") continue;
    if (/^batons\/[\w.-]+\.json$/.test(k)) {
      assertStub(v);
      continue;
    }
    assert.ok(k.endsWith(".enc"), `${k} 가 암호화되지 않음`);
    assert.ok(!v.includes(Buffer.from("히어로")) && !v.includes(Buffer.from('"holder"')), `${k} 에 평문`);
  }
  assert.ok(raw.files().has("batons/s1.json.enc"));
  const marker = raw.files().get("tensei-key.json").toString("utf8");
  assert.equal(JSON.parse(marker).root, "");
  assert.ok(!marker.includes(key));
  assertStub(raw.files().get("batons/s1.json"));
  ok("저장소에는 암호문만 (바통 포함, 폴더도 기본 암호화). 0.1 PC용 평문 자리표시에는 컴퓨터 이름이 없음");

  // 0.1 이 남긴 평문 바통도 읽는다
  const tr0 = path.join(path.dirname(tr), "s0.jsonl");
  fs.writeFileSync(tr0, line({ type: "user", message: { role: "user", content: "옛 세션" } }));
  raw.write("batons/s0.json", Buffer.from(JSON.stringify({ sessionId: "s0", holder: "pcZ", at: "2026-12-01T00:00:00.000Z" })));
  const in0 = { session_id: "s0", transcript_path: tr0, cwd: cwdA };
  assert.match(await hook(A, "stop", in0), /'pcZ' 로 넘어갔습니다/);
  assert.equal(JSON.parse(await run(A, "take", "s0")).from, "pcZ");
  assert.ok(raw.files().has("batons/s0.json.enc"));
  assertStub(raw.files().get("batons/s0.json"));
  assert.match(uploadNotice(await hook(A, "stop", in0)), /메시지 1개/);
  ok("0.1 의 평문 바통을 읽고, 다시 쓸 때는 암호화하고 평문 자리에는 이름 없는 자리표시만");

  // 큰 대화: 여러 조각 → 다음 턴엔 마지막 조각만 다시 씀
  fs.appendFileSync(tr, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(700 * 1024) }] } }));
  await hook(A, "stop", inA);
  const w0 = forge.stats.writes;
  fs.appendFileSync(tr, line({ type: "user", message: { role: "user", content: "다음 턴" } }));
  await hook(A, "stop", inA);
  if (backend !== "folder") assert.equal(forge.stats.writes - w0, 2, "마지막 조각 + 인덱스만 써야 함");
  ok("큰 대화는 조각으로, 다음 턴엔 바뀐 조각만");

  // B 에서 목록 → 다른 경로로 이어받기
  assert.match(await run(B, "list", "pcA"), /s1 {2}\[pcA\] {2}히어로 영상 자동재생으로 바꿔줘 {2}\(5개\)/);
  const res = JSON.parse(await run(B, "pull", "pcA", "s1", "--cwd", cwdB));
  const restored = fs.readFileSync(res.transcript, "utf8");
  for (const l of restored.trim().split("\n")) JSON.parse(l);
  assert.ok(!restored.includes("work\\\\proj") && !restored.includes("C:/work/proj"));
  assert.equal(JSON.parse(restored.split("\n")[1]).cwd, cwdB);
  assert.match(JSON.parse(restored.split("\n")[2]).message.content[0].text, /^D:\\home\\proj\\src\\Hero\.tsx .* D:\\home\\proj\/README\.md/);
  assert.equal(res.baton.holder, "pcB");
  assert.equal(path.basename(path.dirname(res.transcript)), "D--home-proj");
  ok("다른 PC로 이어받기: 원본 전체 복원, 경로 변환, 바통 pcB");

  // A 가 계속 치면 → 올리지 않고 경고
  fs.appendFileSync(tr, line({ type: "user", message: { role: "user", content: "pcA 에서 더" } }));
  assert.match(await hook(A, "stop", inA), /'pcB' 로 넘어갔습니다/);
  assert.match(await hook(A, "session-start", inA), /바통은 'pcB'/);
  ok("바통 없는 PC: 업로드 막고 경고");

  // B 가 이어서 → B 아래로 바뀐 조각만
  const inB = { session_id: "s1", transcript_path: res.transcript, cwd: cwdB };
  const w1 = forge.stats.writes;
  fs.appendFileSync(res.transcript, line({ type: "user", message: { role: "user", content: "pcB 에서 이어서" } }));
  assert.match(uploadNotice(await hook(B, "stop", inB)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 \(.+ · 메시지 6개\)$/);
  if (backend !== "folder") assert.equal(forge.stats.writes - w1, 2);
  assert.match(await run(B, "list", "pcB"), /\(6개\)/);
  ok("바통 가진 PC가 이어서 백업 (바뀐 조각만)");

  // 다시 A 로
  const back = JSON.parse(await run(A, "pull", "pcB", "s1", "--cwd", cwdA));
  const restoredA = fs.readFileSync(tr, "utf8");
  assert.ok(restoredA.includes("pcB 에서 이어서") && !restoredA.includes("pcA 에서 더"));
  assert.equal(JSON.parse(restoredA.split("\n")[1]).cwd, cwdA);
  assert.ok(back.backupPath && fs.readFileSync(back.backupPath, "utf8").includes("pcA 에서 더"));
  ok("왕복: 최신본 복원, 갈라졌던 원래 기록은 보관");

  // 키가 다른 PC는 못 읽음
  const C = env("C");
  await assert.rejects(run(C, "init", "--machine", "pcC", ...legacyArgs, "--key", "wrong-key"), /키가 이 저장소와 맞지 않습니다/);
  ok("키가 다르면 연결 거부");
  await assert.rejects(run(C, "init", "--machine", "pcC", ...legacyArgs), /이미 pcA, pcB 의 (암호화된 )?백업이 있습니다/);
  ok("키 없이 기존 저장소에 init 하면 새 키를 만들지 않고 거부");
  if (backend !== "folder") {
    await assert.rejects(sh("tensei.mjs", ["join", "--machine", "pcC"], { ...C, TENSEI_CONNECT: code.slice(0, 40) }), /연결 코드가 잘렸거나/);
    await assert.rejects(shAll("tensei.mjs", ["join", "--machine", "pcC"], C, code.slice(0, 50) + "\n\n"), /연결 코드가 잘렸거나/);
    const noRepo = "tensei-secret:v1:" + Buffer.from(JSON.stringify({ backend, repo: "me/no-such-repo", key })).toString("base64url");
    await assert.rejects(sh("tensei.mjs", ["join", "--machine", "pcC"], { ...C, TENSEI_CONNECT: noRepo }), /찾을 수 없습니다/);
    assert.equal(forge.repos.has("me/no-such-repo"), false);
    ok("연결할 때 없는 저장소는 만들지 않음");
  }

  // MCP
  const mcp = await sh("mcp-server.mjs", [], B, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
    { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "tensei_list_sessions", arguments: { machine: "pcA" } } },
    { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "tensei_list_sessions", arguments: { machine: "nope" } } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n");
  const replies = Object.fromEntries(mcp.trim().split("\n").map((l) => JSON.parse(l)).map((r) => [r.id, r]));
  assert.equal(replies[1].result.serverInfo.name, "tensei");
  assert.equal(replies[2].result.tools.length, 5);
  assert.match(replies[3].result.content[0].text, /"sessionId": "s1"/);
  assert.equal(replies[4].result.isError, true);
  ok("MCP 서버");

  // 대시보드
  const { spawn } = await import("node:child_process");
  const port = 40000 + Math.floor(Math.random() * 20000);
  const ui = spawn(process.execPath, [path.join(root, "bin", "tensei.mjs"), "ui", "--no-open", "--port", String(port)], { env: B });
  try {
    const url = await new Promise((resolve, reject) => {
      let s = "";
      ui.stdout.on("data", (d) => { s += d; const m = s.match(/http:\/\/127\.0\.0\.1:\d+\/\?t=[\w-]+/); if (m) resolve(m[0]); });
      ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐")));
    });
    const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
    assert.equal((await fetch(origin + "/")).status, 403, "토큰 없이 페이지가 열림");
    const page = await (await fetch(url)).text();
    assert.match(page, /<title>tensei( dashboard)?<\/title>/);
    const asset = page.match(/\/_next\/static\/[^"']+\.js/)?.[0];
    if (asset) assert.equal((await fetch(origin + asset)).status, 200, "빌드 파일을 서빙하지 못함");
    assert.notEqual((await fetch(origin + "/..%2F..%2Fpackage.json")).status, 200, "대시보드 폴더 밖 파일이 열림");
    assert.notEqual((await fetch(origin + "/_next/..%2F..%2F..%2Fpackage.json")).status, 200, "대시보드 폴더 밖 파일이 열림");
    assert.equal((await fetch(origin + "/api/status")).status, 403, "토큰 없이 API 가 열림");
    const call = async (method, p, body) => {
      const r = await fetch(origin + p, { method, headers: { "X-Tensei-Token": t, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
      return { status: r.status, body: await r.json() };
    };
    const st = await call("GET", "/api/status");
    assert.equal(st.body.machine, "pcB");
    assert.equal(st.body.encrypted, true);
    if (backend === "folder") assert.equal(st.body.token, null);
    else assert.deepEqual(st.body.token, { source: dedicatedVar, dedicated: true });
    assert.equal((await call("GET", "/api/sessions?machine=pcA")).body[0].sessionId, "s1");
    assert.equal((await call("GET", "/api/sessions?machine=..%2F..")).status, 400, "잘못된 이름을 막지 못함");
    const rr = await call("POST", "/api/restore", { machine: "pcA", sessionId: "s1", targetCwd: cwdB });
    assert.equal(rr.body.baton.holder, "pcB");
    const lk = (await call("GET", "/api/link")).body;
    assert.equal(decodeCode(lk.code).key, key);
    assert.match(lk.command, /^tensei join --machine/);
    assert.ok(!lk.command.includes(key));
    assert.equal((await call("POST", "/api/open-terminal", { cwd: "C:\\x'; calc; '", sessionId: "a;calc" })).status, 400);
    assert.equal((await call("POST", "/api/rekey", {})).status, 400, "확인 없이 키 교체가 됨");
    ok("대시보드: 토큰 없는 접근 차단, 상태(토큰 출처)·목록·이어받기·연결 코드, 확인 없는 키 교체 거부");
  } finally {
    ui.kill();
  }

  // ---------- 키 교체 ----------

  // B 의 새 세션 (예전 키로 올라감)
  const trB2 = path.join(T, "B", ".claude", "projects", "D--home-proj", "s2.jsonl");
  fs.writeFileSync(trB2, line({ type: "user", message: { role: "user", content: "pcB 의 새 세션" } }));
  const inB2 = { session_id: "s2", transcript_path: trB2, cwd: cwdB };
  uploadNotice(await hook(B, "stop", inB2));
  if (backend !== "folder") {
    fs.appendFileSync(trB2, line({ type: "user", message: { role: "user", content: "한도에 걸린 턴" } }));
    forge.limits.rateLimit = 1;
    const limited = uploadNotice(await hook(B, "stop", inB2));
    forge.limits.rateLimit = 0;
    assert.match(limited, /요청 한도\(rate limit\)/);
    assert.ok(!limited.includes("권한 없음"), "요청 한도를 권한 오류로 알림");
    assert.match(uploadNotice(await hook(B, "stop", inB2)), /^✓ .*메시지 2개/);
    ok("훅이 요청 한도에 걸리면 '요청 한도'로 알리고 (권한 오류 아님), 다음 턴에 올림");
  }
  const s2Messages = backend === "folder" ? 1 : 2;

  // 도중에 못 읽는 파일이 있으면: 아무것도 바꾸지 않고 멈춘다. 예전 키가 그대로 통한다.
  const keyFile = path.join(T, "A", ".tensei", "key");
  raw.write("machines/pcX/index.json.enc", Buffer.concat([Buffer.from("TNS1"), crypto.randomBytes(80)]));
  const beforeFail = raw.snapshot();
  await assert.rejects(run(A, "rekey", "--yes"), /키를 바꾸지 못했습니다/);
  assert.equal(raw.snapshot(), beforeFail, "실패한 키 교체가 저장소를 바꿈");
  assert.equal(fs.readFileSync(keyFile, "utf8"), key);
  assert.ok(!fs.existsSync(path.join(T, "A", ".tensei", "key.pending")));
  assert.match(await run(B, "list", "pcA"), /s1/);
  raw.remove("machines/pcX/index.json.enc");
  ok("키 교체가 도중에 실패하면 저장소·키 모두 그대로");

  // 동기화 서비스가 남기는 충돌 사본과 tensei 형식이 아닌 이름: 멈추지 않고 옮기지 않으며, 예전 위치와 함께 지운다.
  const junk = Buffer.concat([Buffer.from("TNS1"), crypto.randomBytes(80)]);
  raw.write("machines/pcA/index.sync-conflict-20261201-120000-ABCDEFG.json.enc", junk);
  raw.write("machines/pcB/sessions/s2/0000.sync-conflict-20261201-120000-ABCDEFG.part.enc", junk);
  raw.write("batons/s1 (conflicted copy 2026-12-01).json.enc", junk);
  raw.write("machines/pc (1)/index.json.enc", junk);
  // GitHub contents API 의 폴더 목록 개수 제한(실제는 1,000개)을 흉내 낸다. 키 교체는 그 목록에 기대지 않아야 한다.
  forge.limits.listCap = 2;
  // 요청 한도에 한 번 걸려도 기다렸다가 이어 간다.
  forge.limits.rateLimit = backend === "folder" ? 0 : 1;
  const commitsBefore = forge.stats.commits;
  const rkAll = await shAll("tensei.mjs", ["rekey", "--yes"], A);
  forge.limits.listCap = Infinity;
  const rk = rkAll.stdout;
  assert.match(rk, /키를 바꿨습니다/);
  assert.match(rk, /tensei 형식이 아닌 파일 4개\(동기화 충돌 사본 등\)는 옮기지 않고 지웠습니다/);
  if (backend !== "folder") {
    assert.equal(forge.limits.rateLimit, 0);
    assert.match(rkAll.stderr, /요청 한도\(rate limit\)에 걸려 \d+초 기다렸다가/);
    const moved = Number(rk.match(/파일 (\d+)개를 새 키로/)[1]);
    // 묶어 쓰기: 새 위치 쓰기 1 + 표식 1 + 예전 위치 지우기 1
    assert.ok(forge.stats.commits - commitsBefore <= 3 && moved > 3, `커밋 ${forge.stats.commits - commitsBefore}개 (파일 ${moved}개)`);
  }
  const newCode = codeLine(rk);
  const newK = decodeCode(newCode).key;
  assert.ok(newK && newK !== key);
  assert.equal(fs.readFileSync(keyFile, "utf8"), newK);
  const files = raw.files();
  const marker2 = JSON.parse(files.get("tensei-key.json"));
  assert.match(marker2.root, /^k\/[0-9a-f]{16}$/);
  for (const [k, v] of files) {
    if (k === "tensei-key.json") continue;
    assert.ok(k.startsWith(`${marker2.root}/`), `예전 위치에 남은 파일: ${k}`);
    assert.ok(k.endsWith(".enc") && !v.includes(Buffer.from("히어로")), `${k} 에 평문`);
  }
  assert.deepEqual([...files.keys()].filter((k) => k.startsWith(`${marker2.root}/batons/`)).sort(), ["s0", "s1", "s2"].map((id) => `${marker2.root}/batons/${id}.json.enc`));
  assert.match(await run(A, "list", "pcA"), /s1 {2}\[pcB\]/);
  assert.match(await run(A, "list", "pcB"), /s2 {2}\[pcB\] {2}pcB 의 새 세션/);
  ok("rekey: 모든 PC의 기록·바통을 새 키로 새 위치에 옮기고, 충돌 사본까지 예전 위치는 비움, 새 연결 코드 출력");
  if (backend !== "folder") ok("rekey: 파일을 커밋 몇 개로 묶어 쓰고, 요청 한도에 걸리면 기다렸다 이어 감, 목록 개수 제한에 기대지 않음");

  await assert.rejects(sh("tensei.mjs", ["join", "--machine", "pcC", ...storeArgs], { ...env("C2"), TENSEI_CONNECT: code }), /키가 이 저장소와 맞지 않습니다/);
  ok("예전 연결 코드(예전 키)로는 연결 거부");

  // 예전 키를 가진 B: 아무것도 쓰지 않고 다시 연결하라고 안내
  fs.appendFileSync(trB2, line({ type: "user", message: { role: "user", content: "키 바뀐 뒤 pcB 에서" } }));
  const beforeStale = raw.snapshot();
  assert.match(uploadNotice(await hook(B, "stop", inB2)), /^⚠ tensei: 저장소의 암호화 키가 바뀌었습니다.*tensei join --machine/);
  assert.equal(raw.snapshot(), beforeStale, "예전 키를 가진 PC가 저장소에 썼음");
  assert.match(await hook(B, "session-start", inB2), /키가 바뀌었습니다/);
  await assert.rejects(run(B, "list", "pcA"), /키가 바뀌었습니다/);
  ok("예전 키를 가진 PC: 올리지 않고 새 연결 코드로 다시 연결하라고 안내");

  await sh("tensei.mjs", ["join", "--machine", "pcB", ...storeArgs], { ...B, TENSEI_CONNECT: newCode });
  assert.match(uploadNotice(await hook(B, "stop", inB2)), new RegExp(`메시지 ${s2Messages + 1}개`));
  const got = JSON.parse(await run(A, "pull", "pcB", "s2", "--cwd", cwdA));
  assert.ok(fs.readFileSync(got.transcript, "utf8").includes("키 바뀐 뒤 pcB 에서"));
  ok("새 연결 코드로 다시 연결하면 다시 백업되고, 다른 PC에서 새 키로 읽힘");

  if (backend !== "folder") {
    assert.ok(forge.stats.messages.length > 10);
    assert.deepEqual([...new Set(forge.stats.messages)], ["tensei: sync"]);
    ok("커밋 메시지에 컴퓨터 이름·세션 ID·메시지 수가 없음");
  }

  fs.rmSync(T, { recursive: true, force: true });
}

// 0.1 때처럼 암호화 없이 쓰는 동기화 폴더: 그대로 계속 쓰이고, rekey 로 암호화를 켤 수 있다.
async function plainFolder() {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-plain-"));
  const store = path.join(T, "shared");
  const env = (m) => makeEnv(T, m);
  const A = env("A"), B = env("B");
  const run = (E, ...args) => sh("tensei.mjs", args, E);
  const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], E, JSON.stringify(input));
  const raw = storeAccess("folder", store);
  console.log("\n[folder, 암호화 없이]");

  const a = await shAll("tensei.mjs", ["init", "--machine", "pcA", "--backend", "folder", "--store", store, "--no-encrypt"], A);
  assert.match(a.stderr, /--no-encrypt/);
  assert.match(a.stdout, /암호화 꺼짐/);
  const tr = path.join(T, "A", ".claude", "projects", "C--work-proj", "p1.jsonl");
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr, line({ type: "user", message: { role: "user", content: "평문 세션" } }));
  uploadNotice(await hook(A, "stop", { session_id: "p1", transcript_path: tr, cwd: cwdA }));
  assert.ok(raw.files().has("machines/pcA/index.json"));
  ok("--no-encrypt 는 경고하고 암호화 없이");

  // 플래그 없이 init (기본은 암호화) 해도, 이미 평문으로 쓰는 폴더면 새 키를 만들어 섞지 않는다.
  const b = await run(B, "init", "--machine", "pcB", "--backend", "folder", "--store", store);
  assert.match(b, /암호화 없이 쓰이고 있어서/);
  assert.match(b, /암호화 꺼짐/);
  assert.match(await run(B, "list", "pcA"), /평문 세션/);
  const lo = await run(A, "link");
  assert.ok(!lo.includes("[비밀]"));
  assert.equal(decodeCode(codeLine(lo)).key, undefined);
  await assert.rejects(run(env("C"), "init", "--machine", "pcC", "--backend", "github", "--repo", "me/x", "--no-encrypt"), /항상 암호화/);
  ok("예전처럼 암호화 없이 쓰던 폴더도 그대로 동작, 새 PC가 키를 만들어 섞지 않음");

  raw.write("machines/pcA/index.sync-conflict-20261201-120000-ABCDEFG.json", Buffer.from(JSON.stringify({ sessions: { p1: { title: "평문 세션" } } })));
  raw.write("machines/pcA/sessions/p1/0000.sync-conflict-20261201-120000-ABCDEFG.part", Buffer.from("평문 세션"));
  const rk = await run(A, "rekey", "--yes");
  assert.match(rk, /파일 2개\(동기화 충돌 사본 등\)는 옮기지 않고 지웠습니다/);
  const newCode = codeLine(rk);
  assert.ok(decodeCode(newCode).key);
  for (const [k, v] of raw.files()) if (k !== "tensei-key.json") assert.ok(k.endsWith(".enc") && !v.includes(Buffer.from("평문 세션")), `${k} 에 평문`);
  const trB = path.join(T, "B", ".claude", "projects", "D--home-proj", "p2.jsonl");
  fs.mkdirSync(path.dirname(trB), { recursive: true });
  fs.writeFileSync(trB, line({ type: "user", message: { role: "user", content: "B 의 세션" } }));
  const inB = { session_id: "p2", transcript_path: trB, cwd: cwdB };
  const before = raw.snapshot();
  assert.match(uploadNotice(await hook(B, "stop", inB)), /^⚠ tensei: 이 저장소는 암호화되어 있는데 이 PC에는 키가 없습니다/);
  assert.equal(raw.snapshot(), before);
  await sh("tensei.mjs", ["join", "--machine", "pcB", "--store", store], { ...B, TENSEI_CONNECT: newCode });
  assert.match(await run(B, "list", "pcA"), /평문 세션/);
  assert.match(uploadNotice(await hook(B, "stop", inB)), /^✓/);
  ok("rekey 로 암호화를 켜면 평문은 충돌 사본까지 남지 않고, 키 없는 PC는 멈추고, 새 연결 코드로 다시 연결");

  fs.rmSync(T, { recursive: true, force: true });
}

// 0.1 이 쓰던 저장소 (키 표식 없음, 평문 바통): 그대로 읽고, 연결할 때는 다른 PC의 기록으로 키를 확인한다.
async function legacyStore() {
  forge.repos.clear();
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-legacy-"));
  const env = (m) => makeEnv(T, m);
  const A = env("A"), B = env("B");
  const run = (E, ...args) => sh("tensei.mjs", args, E);
  const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], E, JSON.stringify(input));
  const raw = storeAccess("github", null);
  console.log("\n[github, 0.1 형식 저장소]");

  await run(A, "init", "--machine", "pcA", "--backend", "github", "--repo", "tensei-sessions");
  const tr = path.join(T, "A", ".claude", "projects", "C--work-proj", "s1.jsonl");
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr, line({ type: "user", message: { role: "user", content: "옛 저장소 세션" } }));
  const inA = { session_id: "s1", transcript_path: tr, cwd: cwdA };
  uploadNotice(await hook(A, "stop", inA));
  const code = codeLine(await run(A, "link"));
  // 0.1 형식으로 되돌린다: 표식 없음, 평문 바통
  raw.remove("tensei-key.json");
  raw.remove("batons/s1.json.enc");
  raw.write("batons/s1.json", Buffer.from(JSON.stringify({ sessionId: "s1", holder: "pcA", at: "2026-12-01T00:00:00.000Z" })));
  assert.match(await run(A, "list", "pcA"), /s1 {2}\[pcA\] {2}옛 저장소 세션/);

  const wrong = "tensei-secret:v1:" + Buffer.from(JSON.stringify({ backend: "github", repo: "me/tensei-sessions", key: "wrong" })).toString("base64url");
  await assert.rejects(sh("tensei.mjs", ["join", "--machine", "pcC"], { ...env("C"), TENSEI_CONNECT: wrong }), /키가 이 저장소와 맞지 않습니다/);
  assert.ok(!raw.files().has("tensei-key.json"), "틀린 키로 표식을 만들었음");
  await sh("tensei.mjs", ["join", "--machine", "pcB"], { ...B, TENSEI_CONNECT: code });
  assert.equal(JSON.parse(raw.files().get("tensei-key.json")).root, "");
  assert.match(await run(B, "list", "pcA"), /옛 저장소 세션/);
  ok("표식 없는 저장소: 그대로 읽고, 틀린 키는 다른 PC 기록으로 거부, 맞는 키로 연결하면 표식 생성");

  fs.appendFileSync(tr, line({ type: "user", message: { role: "user", content: "다음 턴" } }));
  assert.match(uploadNotice(await hook(A, "stop", inA)), /^✓/);
  assert.ok(raw.files().has("batons/s1.json.enc"), "이 PC가 가진 평문 바통이 암호화되지 않음");
  assertStub(raw.files().get("batons/s1.json"));
  ok("이 PC가 가진 0.1 평문 바통은 다음 백업 때 암호화 (평문 자리에는 자리표시)");

  // 0.1 PC(pcOld)와 섞여 쓰는 동안: 0.1 은 평문 batons/<id>.json 만 읽는다.
  const pulled = JSON.parse(await run(B, "pull", "pcA", "s1", "--cwd", cwdB));
  const stub = assertStub(raw.files().get("batons/s1.json"));
  assert.notEqual(stub.holder, "pcOld"); // 0.1 PC는 이걸 남의 바통으로 보고 올리지 않고 경고한다
  fs.appendFileSync(tr, line({ type: "user", message: { role: "user", content: "pcA 에서 더" } }));
  assert.match(await hook(A, "stop", inA), /'pcB' 로 넘어갔습니다/);
  // 0.1 PC가 `tensei take` 로 평문 바통을 쓰면 (자리표시보다 새것) 0.2 PC들도 그걸 따른다.
  raw.write("batons/s1.json", Buffer.from(JSON.stringify({ sessionId: "s1", holder: "pcOld", at: new Date(Date.now() + 1000).toISOString(), from: stub.holder })));
  const inB = { session_id: "s1", transcript_path: pulled.transcript, cwd: cwdB };
  fs.appendFileSync(pulled.transcript, line({ type: "user", message: { role: "user", content: "pcB 에서" } }));
  assert.match(await hook(B, "stop", inB), /'pcOld' 로 넘어갔습니다/);
  assert.match(await hook(B, "session-start", inB), /바통은 'pcOld'/);
  assert.equal(JSON.parse(await run(B, "take", "s1")).from, "pcOld");
  assertStub(raw.files().get("batons/s1.json"));
  assert.match(uploadNotice(await hook(B, "stop", inB)), /^✓/);
  ok("0.1 PC와 섞여 쓰기: 0.1 은 자리표시로 남의 바통을 알아보고, 0.1 이 가져간 바통은 0.2 도 따름");
  fs.rmSync(T, { recursive: true, force: true });
}

try {
  for (const b of ["folder", "github", "gitlab"]) {
    forge.repos.clear();
    await scenario(b);
  }
  await plainFolder();
  await legacyStore();
  console.log("\n모두 통과");
} finally {
  await forge.close();
}
