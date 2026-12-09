// 두 컴퓨터(pcA, pcB)를 흉내 내, folder / GitHub / GitLab 세 저장소에서 같은 시나리오를 확인한다.
// GitHub·GitLab 은 test/mock-forge.mjs 의 가짜 API 를 쓴다. 실행: node test/e2e.mjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startMockForge } from "./mock-forge.mjs";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const forge = await startMockForge();
const line = (o) => JSON.stringify(o) + "\n";
const cwdA = "C:\\work\\proj";
const cwdB = "D:\\home\\proj";

function sh(script, args, env, input) {
  return new Promise((resolve, reject) => {
    const p = execFile(process.execPath, [path.join(root, "bin", script), ...args], { env, encoding: "utf8", maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${script} ${args.join(" ")} 실패: ${stderr || err.message}`));
      else resolve(stdout);
    });
    p.stdin.end(input ?? "");
  });
}

async function scenario(backend) {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-${backend}-`));
  const store = path.join(T, "shared");
  const env = (m) => {
    const e = { ...process.env, TENSEI_HOME: path.join(T, m, ".tensei"), TENSEI_CLAUDE_HOME: path.join(T, m, ".claude"), TENSEI_GITHUB_API: `${forge.base}/gh`, TENSEI_GITLAB_API: `${forge.base}/gl/api/v4`, GITHUB_TOKEN: "gh-token", GITLAB_TOKEN: "gl-token" };
    delete e.TENSEI_KEY; delete e.TENSEI_MACHINE; delete e.TENSEI_STORE; delete e.TENSEI_BACKEND; delete e.TENSEI_REPO;
    return e;
  };
  const A = env("A"), B = env("B");
  const run = (E, ...args) => sh("tensei.mjs", args, E);
  const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], E, JSON.stringify(input));
  const ok = (msg) => console.log(`  ✓ ${msg}`);
  console.log(`\n[${backend}]`);

  // 설정: A 가 저장소를 만들고, link 로 나온 명령으로 B 를 연결
  const initArgs = backend === "folder" ? ["--backend", "folder", "--store", store, "--encrypt"] : ["--backend", backend, "--repo", "tensei-sessions"];
  assert.match(await run(A, "init", "--machine", "pcA", ...initArgs), /설정 완료/);
  if (backend !== "folder") assert.equal(forge.repos.get("me/tensei-sessions")?.private, true);
  const linkCmd = (await run(A, "link")).split("\n").find((l) => l.startsWith("tensei init"));
  const key = linkCmd.match(/--key (\S+)/)[1];
  const bArgs = backend === "folder" ? ["--backend", "folder", "--store", store, "--key", key] : ["--backend", backend, "--repo", "me/tensei-sessions", "--key", key];
  await run(B, "init", "--machine", "pcB", ...bArgs);
  ok("init + link: 비공개 저장소 생성, 키 공유");

  // A 에서 대화
  const tr = path.join(T, "A", ".claude", "projects", "C--work-proj", "s1.jsonl");
  fs.mkdirSync(path.dirname(tr), { recursive: true });
  fs.writeFileSync(tr,
    line({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" }, cwd: cwdA }) +
    line({ type: "user", message: { role: "user", content: "히어로 영상 자동재생으로 바꿔줘" }, cwd: cwdA, sessionId: "s1" }) +
    line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${cwdA}\\src\\Hero.tsx 를 고쳤습니다. C:/work/proj/README.md 도.` }] }, cwd: cwdA }));
  const inA = { session_id: "s1", transcript_path: tr, cwd: cwdA, hook_event_name: "Stop" };
  assert.equal(await hook(A, "stop", inA), "");
  const reqBefore = forge.stats.requests;
  assert.equal(await hook(A, "stop", inA), "");
  if (backend !== "folder") assert.equal(forge.stats.requests, reqBefore, "변경 없는 턴에 네트워크를 썼음");
  ok("턴 백업, 변경 없는 턴은 네트워크 없이 건너뜀");

  // 저장소에 평문이 없어야 함
  const rawStore = backend === "folder"
    ? fs.readdirSync(store, { recursive: true }).filter((f) => fs.statSync(path.join(store, f)).isFile()).map((f) => [f, fs.readFileSync(path.join(store, f))])
    : [...forge.repos.get("me/tensei-sessions").files.entries()];
  for (const [k, v] of rawStore) if (!k.replaceAll("\\", "/").startsWith("batons/")) assert.ok(!v.includes(Buffer.from("히어로")), `${k} 에 평문`);
  ok("저장소에는 암호문만 (바통 파일 제외)");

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
  assert.equal(await hook(B, "stop", inB), "");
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
  await assert.rejects(run(C, "init", "--machine", "pcC", ...bArgs.slice(0, -1), "wrong-key"), /키가 이 저장소와 맞지 않습니다/);
  ok("키가 다르면 연결 거부");
  await assert.rejects(run(C, "init", "--machine", "pcC", ...bArgs.slice(0, -2), ...(backend === "folder" ? ["--encrypt"] : [])), /이미 pcA, pcB 의 (암호화된 )?백업이 있습니다/);
  ok("키 없이 기존 저장소에 init 하면 새 키를 만들지 않고 거부");
  if (backend !== "folder") {
    await assert.rejects(run(C, "init", "--machine", "pcC", "--backend", backend, "--repo", "me/no-such-repo", "--key", key), /찾을 수 없습니다/);
    assert.equal(forge.repos.has("me/no-such-repo"), false);
    ok("--key 로 연결할 때 없는 저장소는 만들지 않음");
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
    assert.equal((await call("GET", "/api/sessions?machine=pcA")).body[0].sessionId, "s1");
    assert.equal((await call("GET", "/api/sessions?machine=..%2F..")).status, 400, "잘못된 이름을 막지 못함");
    const rr = await call("POST", "/api/restore", { machine: "pcA", sessionId: "s1", targetCwd: cwdB });
    assert.equal(rr.body.baton.holder, "pcB");
    assert.match((await call("GET", "/api/link")).body.command, new RegExp(`--key ${key}`));
    ok("대시보드: 토큰 없는 접근 차단, 상태·목록·이어받기·연결 명령");
  } finally {
    ui.kill();
  }

  fs.rmSync(T, { recursive: true, force: true });
}

try {
  for (const b of ["folder", "github", "gitlab"]) {
    forge.repos.clear();
    await scenario(b);
  }
  console.log("\n모두 통과");
} finally {
  await forge.close();
}
