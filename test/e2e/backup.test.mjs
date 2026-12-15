// 예전 test/e2e.mjs 의 scenario(backend) 를 옮긴 것: 설정·연결, 턴 백업, 이어받기·바통, MCP, 대시보드, 키 교체.
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  useForge, makeEnv, sh, shAll, later, cleanup, uploadNotice, decodeCode, codeLine, storeAccess, assertStub,
  root, line, cwdA, cwdB, dirA, dirB, reEscape, jsonPath, fwdPath, ok,
} from "../helpers/e2e.mjs";

const forge = await useForge();

describe("기본 흐름: 설정·연결, 턴 백업, 이어받기·바통, MCP, 대시보드, 키 교체", () => {
  for (const backend of ["folder", "github", "gitlab"]) {
    test(`[${backend}] init·link·join, 턴 백업, 다른 PC로 이어받기, MCP·대시보드, rekey`, async () => {
      // 예전 한 번에 돌리던 때처럼 저장소마다 가짜 API 의 저장소를 비우고 시작한다.
      forge.repos.clear();
      const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-${backend}-`));
      try {
        const store = path.join(T, "shared");
        const env = (m, extra) => makeEnv(T, m, extra);
        // B 는 tensei 전용 토큰 변수를 쓰고, 일반 변수에는 틀린 값을 넣어 우선순위를 확인한다.
        const dedicatedVar = backend === "github" ? "TENSEI_GITHUB_TOKEN" : "TENSEI_GITLAB_TOKEN";
        const A = env("A");
        const B = env("B", backend === "github" ? { TENSEI_GITHUB_TOKEN: "gh-token", GITHUB_TOKEN: "bad" } : backend === "gitlab" ? { TENSEI_GITLAB_TOKEN: "gl-token", GITLAB_TOKEN: "bad" } : {});
        const run = (E, ...args) => sh("tensei.mjs", args, E);
        const hook = (E, kind, input) => sh("tensei.mjs", ["hook", kind], later(E), JSON.stringify(input));
        const raw = storeAccess(backend, store);
        forge.stats.messages.length = 0;

        // 설정: A 가 저장소를 만들고 (폴더도 기본 암호화), link 로 나온 연결 코드로 B 를 연결
        const storeArgs = backend === "folder" ? ["--store", store] : [];
        const initArgs = backend === "folder" ? ["--backend", "folder", ...storeArgs] : ["--backend", backend, "--repo", "tensei-sessions"];
        assert.match(await run(A, "init", "--machine", "pcA", ...initArgs), /설정 완료: .*암호화 켜짐/);
        if (backend !== "folder") assert.equal(forge.repos.get("me/tensei-sessions")?.private, true);
        // Claude Code 를 쓰지 않은 기기 (대화 폴더 없음): '모두 올라가 있다' 가 아니라 Claude Code 대화가 없다고 알린다
        if (backend === "folder") {
          const projects = path.join(A.TENSEI_CLAUDE_HOME, "projects");
          assert.ok(!fs.existsSync(projects));
          assert.match(await run(A, "upload"), /이 기기에 Claude Code 대화가 없습니다 \(.*projects 폴더가 없음\)/);
          fs.mkdirSync(projects, { recursive: true });
          assert.match(await run(A, "upload"), /올릴 것이 없습니다\. 모든 세션이 저장소에 올라가 있습니다/);
          ok("Claude Code 대화 폴더가 없는 기기: 올릴 것이 없는 까닭을 따로 알림");
        }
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
        const tr = path.join(T, "A", ".claude", "projects", dirA, "s1.jsonl");
        fs.mkdirSync(path.dirname(tr), { recursive: true });
        fs.writeFileSync(tr,
          line({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" }, cwd: cwdA }) +
          line({ type: "user", message: { role: "user", content: "히어로 영상 자동재생으로 바꿔줘" }, cwd: cwdA, sessionId: "s1" }) +
          line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `${cwdA}\\src\\Hero.tsx 를 고쳤습니다. ${fwdPath(cwdA)}/README.md 도.` }] }, cwd: cwdA }));
        const inA = { session_id: "s1", transcript_path: tr, cwd: cwdA, hook_event_name: "Stop" };
        const label = backend === "folder" ? store : backend === "github" ? "github.com/me/tensei-sessions" : `${new URL(forge.base).host}/me/tensei-sessions`;
        // 올린 턴에는 한 줄 알림 (저장소 이름·메시지 수), 키·토큰은 없어야 함
        const commits0 = forge.stats.commits;
        const notice = uploadNotice(await hook(A, "stop", inA));
        assert.equal(notice, `✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 (${label} · 메시지 3개)`);
        for (const secret of [key, "gh-token", "gl-token"]) assert.ok(!notice.includes(secret), "알림에 키·토큰이 들어 있음");
        // 조각 + 인덱스 + 바통(암호문과 0.1 PC용 자리표시)을 커밋 하나로
        if (backend !== "folder") assert.equal(forge.stats.commits - commits0, 1, "첫 백업이 커밋 하나가 아님");
        const reqBefore = forge.stats.requests;
        assert.equal(await hook(A, "stop", inA), "", "변경 없는 턴에 알림을 냄");
        if (backend !== "folder") assert.equal(forge.stats.requests, reqBefore, "변경 없는 턴에 네트워크를 썼음");
        ok("턴 백업 + 올렸다는 한 줄 알림 (백업 하나 = 커밋 하나), 변경 없는 턴은 네트워크·알림 없이 건너뜀");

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
        const w0 = forge.stats.writes, c0 = forge.stats.commits;
        fs.appendFileSync(tr, line({ type: "user", message: { role: "user", content: "다음 턴" } }));
        await hook(A, "stop", inA);
        if (backend !== "folder") {
          assert.equal(forge.stats.writes - w0, 2, "마지막 조각 + 인덱스만 써야 함");
          assert.equal(forge.stats.commits - c0, 1, "백업 하나가 커밋 하나가 아님");
        }
        // 조각은 압축(brotli) 뒤 암호화한 0000.br.enc. 700KB 의 반복 글자는 아주 작아진다.
        const stored = [...raw.files()].filter(([k]) => k.startsWith("machines/pcA/sessions/s1/"));
        assert.deepEqual(stored.map(([k]) => k.split("/").pop()).sort(), ["0000.br.enc", "0001.br.enc", "0002.br.enc"]);
        assert.ok(stored.reduce((n, [, v]) => n + v.length, 0) < 20 * 1024, "조각이 압축되지 않음");
        ok("큰 대화는 압축한 조각으로, 다음 턴엔 바뀐 조각만 (커밋 하나)");

        // B 에서 목록 → 다른 경로로 이어받기
        assert.match(await run(B, "list", "pcA"), /s1 {2}\[pcA\] {2}히어로 영상 자동재생으로 바꿔줘 {2}\(5개\)/);
        const res = JSON.parse(await run(B, "pull", "pcA", "s1", "--cwd", cwdB));
        const restored = fs.readFileSync(res.transcript, "utf8");
        for (const l of restored.trim().split("\n")) JSON.parse(l);
        assert.ok(!restored.includes(jsonPath(cwdA)) && !restored.includes(fwdPath(cwdA)));
        assert.equal(JSON.parse(restored.split("\n")[1]).cwd, cwdB);
        assert.match(JSON.parse(restored.split("\n")[2]).message.content[0].text, new RegExp(`^${reEscape(cwdB)}\\\\src\\\\Hero\\.tsx .* ${reEscape(cwdB)}/README\\.md`));
        assert.equal(res.baton.holder, "pcB");
        assert.equal(path.basename(path.dirname(res.transcript)), dirB);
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
        assert.deepEqual(replies[2].result.tools.map((t) => t.name).sort(), ["tensei_list_sessions", "tensei_machines", "tensei_open_dashboard", "tensei_restore_session", "tensei_stop_dashboard", "tensei_take_baton", "tensei_upload_session"]);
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
            let err = ""; ui.stderr.on("data", (d) => { err += d; });
            ui.on("exit", () => reject(new Error("대시보드가 바로 꺼짐: " + err)));
          });
          const origin = new URL(url).origin, t = new URL(url).searchParams.get("t");
          // 페이지(정적 HTML, 비밀 값 없음)는 토큰 없이도 열린다: 새로고침(주소의 ?t= 는 대시보드가 지운다)해도 대시보드가 뜨고,
          // 토큰은 탭의 sessionStorage 에서 다시 읽는다. API 는 토큰이 있어야 한다 (아래).
          const bare = await fetch(origin + "/");
          assert.equal(bare.status, 200, "새로고침(토큰 없는 주소)에 페이지가 열리지 않음");
          assert.ok(!(await bare.text()).includes(t), "페이지에 토큰이 들어 있음");
          assert.equal((await fetch(origin + "/?t=stale")).status, 200, "지난 토큰의 주소에 페이지가 열리지 않음");
          const page = await (await fetch(url)).text();
          assert.match(page, /<title>tensei( dashboard)?<\/title>/i);
          const asset = page.match(/\/_next\/static\/[^"']+\.js/)?.[0];
          if (asset) assert.equal((await fetch(origin + asset)).status, 200, "빌드 파일을 서빙하지 못함");
          // 로고 글꼴(転生 TENSEI): 빌드된 CSS 가 가리키는 woff2 가 font/woff2 로 열리고, CSP 가 같은 출처 글꼴을 허용한다.
          const csp = (await fetch(url)).headers.get("content-security-policy") ?? "";
          assert.match(csp, /font-src 'self'/, "CSP 가 글꼴을 막음");
          // 계정 사진: 필요한 출처만 img-src 에 (GitHub: avatars.githubusercontent.com / GitLab: 설정한 서버와 Gravatar / folder: 없음)
          const imgSrc = csp.match(/img-src ([^;]+)/)[1];
          if (backend === "github") assert.equal(imgSrc, "'self' data: https://avatars.githubusercontent.com");
          else if (backend === "gitlab") assert.equal(imgSrc, `'self' data: https://${new URL(forge.base).host} https://secure.gravatar.com https://www.gravatar.com`);
          else assert.equal(imgSrc, "'self' data:");
          const fonts = [];
          for (const href of page.match(/\/_next\/static\/[^"']+\.css/g) ?? []) {
            const css = await (await fetch(origin + href)).text();
            for (const m of css.matchAll(/url\(([^)]+\.woff2)\)/g)) fonts.push(new URL(m[1], origin + href).pathname);
          }
          for (const f of fonts.length ? [fonts[0], fonts.at(-1)] : []) {
            const r = await fetch(origin + f);
            assert.equal(r.status, 200, "글꼴 파일을 서빙하지 못함: " + f);
            assert.equal(r.headers.get("content-type"), "font/woff2");
            await r.arrayBuffer();
          }
          assert.notEqual((await fetch(origin + "/..%2F..%2Fpackage.json")).status, 200, "대시보드 폴더 밖 파일이 열림");
          assert.notEqual((await fetch(origin + "/_next/..%2F..%2F..%2Fpackage.json")).status, 200, "대시보드 폴더 밖 파일이 열림");
          // 대시보드 페이지는 보안 헤더(CSP)를 붙이는 '/' 로만: 다른 이름으로 같은 파일을 헤더 없이 받지 못한다
          for (const p of ["/index.html", "/INDEX.HTML", "/index.html::$DATA", "/_next/..%2Findex.html"]) assert.equal((await fetch(origin + p)).status, 404, "헤더 없이 페이지가 열림: " + p);
          assert.equal((await fetch(origin + "/api/status")).status, 403, "토큰 없이 API 가 열림");
          const noTok = await fetch(origin + "/api/account");
          assert.equal(noTok.status, 403, "토큰 없이 계정 정보가 열림");
          assert.equal(/** @type {any} */ (await noTok.json()).code, "BAD_TOKEN");
          assert.equal((await fetch(origin + "/api/account", { headers: { "X-Tensei-Token": "stale" } })).status, 403);
          // 잘못된 %-인코딩에도 서버가 죽지 않는다 (다른 사이트의 <img src> 한 줄로 대시보드와 MCP 서버를 끌 수 있었다)
          for (const bad of ["/%E0%A4%A", "/_next/%zz", "/%"]) assert.notEqual((await fetch(origin + bad)).status, 200);
          assert.equal(ui.exitCode, null, "잘못된 주소 하나로 대시보드가 꺼짐");
          // API 가 아닌 없는 주소: 브라우저 언어(Accept-Language)로 고른 오류 화면. 스크립트 없는 CSP, 대시보드 글꼴 CSS 를 함께
          const nfKo = await fetch(origin + "/nope", { headers: { "Accept-Language": "ko-KR,ko;q=0.9,en;q=0.8" } });
          assert.equal(nfKo.status, 404);
          assert.match(nfKo.headers.get("content-type"), /^text\/html/);
          assert.doesNotMatch(nfKo.headers.get("content-security-policy"), /script-src/, "오류 화면에 스크립트를 허용함");
          const nfKoHtml = await nfKo.text();
          assert.match(nfKoHtml, /<html lang="ko"/);
          assert.match(nfKoHtml, /대시보드에 없는 페이지입니다/);
          assert.match(nfKoHtml, /<link rel="stylesheet" href="\/_next\/static\//, "대시보드 글꼴 CSS 를 빌려 오지 않음");
          assert.doesNotMatch(nfKoHtml, /<script/i);
          assert.match(await (await fetch(origin + "/nope", { headers: { "Accept-Language": "fr-FR,de;q=0.5" } })).text(), /<html lang="en"[\s\S]*This page isn’t in the dashboard/, "모르는 언어면 영어");
          // 다른 이름(Host)으로 들어온 요청: 페이지는 127.0.0.1 로 여는 법을 알리는 403 화면(같은 이름으로 CSS 를 다시 받지 않는다), API 는 빈 403
          const uiPort = new URL(origin).port;
          const viaHost = (p, host) =>
            new Promise((resolve, reject) => {
              const r = http.get({ host: "127.0.0.1", port: uiPort, path: p, headers: { Host: host, "Accept-Language": "en" } }, (res) => {
                let body = "";
                res.setEncoding("utf8");
                res.on("data", (c) => (body += c));
                res.on("end", () => resolve({ status: res.statusCode, body }));
              });
              r.on("error", reject);
            });
          const rebind = await viaHost("/", "evil.example:" + uiPort);
          assert.equal(rebind.status, 403);
          assert.match(rebind.body, /Open the dashboard at 127\.0\.0\.1/);
          assert.ok(rebind.body.includes(`href="http://127.0.0.1:${uiPort}/"`), "127.0.0.1 로 가는 링크가 없음");
          assert.doesNotMatch(rebind.body, /<link rel="stylesheet"/, "잘못된 Host 로 CSS 를 다시 받음");
          const rebindApi = await viaHost("/api/status", "evil.example");
          assert.equal(rebindApi.status, 403);
          assert.equal(rebindApi.body, "", "잘못된 Host 의 API 에 내용을 보냄");
          assert.equal((await fetch(url)).status, 200);
          const call = async (method, p, body) => {
            const r = await fetch(origin + p, { method, headers: { "X-Tensei-Token": t, "Content-Type": "application/json" }, body: body && JSON.stringify(body) });
            return { status: r.status, body: /** @type {any} */ (await r.json()) };
          };
          const st = await call("GET", "/api/status");
          assert.equal(st.body.machine, "pcB");
          assert.equal(st.body.encrypted, true);
          if (backend === "folder") assert.equal(st.body.token, null);
          else assert.deepEqual(st.body.token, { source: dedicatedVar, dedicated: true, saved: false, last4: "oken" });
          // 계정: GET /user 의 로그인·이름·프로필·사진만 (이메일 등은 보내지 않음). folder 는 계정이 없다.
          const acct = await call("GET", "/api/account");
          assert.equal(acct.status, 200);
          if (backend === "folder") assert.deepEqual(acct.body, { backend: "folder", login: null, name: null, profileUrl: null, avatarUrl: null, source: null });
          else {
            const site = backend === "github" ? "https://github.com" : `https://${new URL(forge.base).host}`;
            assert.deepEqual(acct.body, {
              backend, login: "me", name: "Me Tester", profileUrl: `${site}/me`, source: "user",
              avatarUrl: backend === "github" ? "https://avatars.githubusercontent.com/u/1?v=4" : `${site}/uploads/-/system/user/avatar/1/avatar.png`,
            });
            const before = forge.stats.requests;
            assert.equal((await call("GET", "/api/account")).body.login, "me");
            assert.equal(forge.stats.requests, before, "계정을 매번 다시 물음 (캐시 없음)");
          }
          assert.equal((await call("GET", "/api/sessions?machine=pcA")).body[0].sessionId, "s1");
          assert.equal((await call("GET", "/api/sessions?machine=..%2F..")).status, 400, "잘못된 이름을 막지 못함");
          // 다른 PC의 세션 미리보기: 저장소의 마지막 조각을 풀어 사람의 말·Claude 의 답만 (읽기만 하고 바통·파일은 그대로)
          const pv = await call("GET", "/api/preview?machine=pcA&sessionId=s1");
          assert.equal(pv.status, 200);
          assert.equal(pv.body.source, "store");
          assert.deepEqual(pv.body.turns.slice(0, 2).map((x) => x.role), ["user", "assistant"]);
          assert.equal(pv.body.turns[0].text, "히어로 영상 자동재생으로 바꿔줘");
          assert.equal((await call("GET", "/api/preview?machine=..%2F..&sessionId=s1")).status, 400, "잘못된 이름을 막지 못함");
          assert.equal((await call("GET", "/api/preview?machine=pcA&sessionId=nope")).status >= 400, true);
          const rr = await call("POST", "/api/restore", { machine: "pcA", sessionId: "s1", targetCwd: cwdB });
          assert.equal(rr.body.baton.holder, "pcB");
          // 다른 PC의 세션: 대시보드가 고른 언어로 안내를 만들 수 있게 코드와 원래 PC·마지막 백업 시각을 함께 보낸다
          assert.equal(rr.body.noteCode, "LAST_BACKUP_MAY_LAG");
          assert.equal(rr.body.from, "pcA");
          assert.ok(rr.body.note && rr.body.lastBackupAt);
          const lk = (await call("GET", "/api/link")).body;
          assert.equal(decodeCode(lk.code).key, key);
          assert.match(lk.command, /^tensei join --machine/);
          assert.ok(!lk.command.includes(key));
          assert.equal((await call("POST", "/api/open-terminal", { cwd: "C:\\x'; calc; '", sessionId: "a;calc" })).status, 400);
          const rk = await call("POST", "/api/rekey", {});
          assert.equal(rk.status, 400, "확인 없이 키 교체가 됨");
          assert.equal(rk.body.code, "REKEY_NOT_CONFIRMED");
          const nf = await call("GET", "/api/sessions?machine=pcZ");
          assert.equal(nf.status, 400);
          assert.equal(nf.body.code, "MACHINE_NOT_FOUND");
          assert.equal(nf.body.params.machine, "pcZ");
          assert.ok(nf.body.params.machines.includes("pcA"));
          assert.match(nf.body.error, /저장소에 없습니다/, "문구는 그대로 한국어");
          assert.equal((await call("GET", "/api/nope")).body.code, "NOT_FOUND");
          ok("대시보드: 페이지는 새로고침해도 열리고 API 는 토큰이 있어야, 상태(토큰 출처)·계정(사진 출처만 CSP 에)·목록·이어받기·연결 코드, 확인 없는 키 교체 거부");
        } finally {
          ui.kill();
        }

        // ---------- 키 교체 ----------

        // B 의 새 세션 (예전 키로 올라감)
        const trB2 = path.join(T, "B", ".claude", "projects", dirB, "s2.jsonl");
        fs.writeFileSync(trB2, line({ type: "user", message: { role: "user", content: "pcB 의 새 세션" } }));
        const inB2 = { session_id: "s2", transcript_path: trB2, cwd: cwdB };
        uploadNotice(await hook(B, "stop", inB2));
        if (backend !== "folder") {
          fs.appendFileSync(trB2, line({ type: "user", message: { role: "user", content: "한도에 걸린 턴" } }));
          forge.limits.rateLimit = 1;
          const limited = uploadNotice(await hook(B, "stop", inB2));
          assert.equal(forge.limits.rateLimit, 0, "요청 한도 응답을 받지 않았음");
          assert.match(limited, /^✓ .*메시지 2개/);
          assert.match(fs.readFileSync(path.join(B.TENSEI_HOME, "logs", "upload.log"), "utf8"), /요청 한도\(rate limit\)에 걸려 \d+초 기다림/);
          ok("백그라운드 업로드는 요청 한도에 걸리면 기다렸다가 마저 올리고, 로그에 남김");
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
        // s1 은 pcB 로 넘어가 pcB 가 올렸으므로 pcA 의 목록에서는 숨는다 (--all 이면 보인다)
        assert.match(await run(B, "list", "pcA", "--all"), /s1/);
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
        // s1 은 pcB 가 올린 사본이 있어 pcA 의 목록에서는 숨는다. --all 로 바통(새 키로 옮긴 것)을 확인한다.
        assert.match(await run(A, "list", "pcA", "--all"), /s1 {2}\[pcB\].*→ pcB/);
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
      } finally {
        // 도중에 실패해도 다음 저장소 종류의 테스트에 남지 않게 바꾼 한도를 되돌린다.
        forge.limits.rateLimit = 0;
        forge.limits.listCap = Infinity;
        cleanup(T);
      }
    });
  }
});
