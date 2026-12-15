// 예전 test/e2e.mjs 의 language() 를 옮긴 것.
// 메시지 언어: 훅 알림·MCP 결과·CLI 가 사용자의 언어를 따른다. 정해지지 않거나 지원하지 않는 언어면 영어.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { useForge, makeEnv, sh, mcpCall, later, cleanup, uploadNotice, transcript, say, line, cwdA, ok } from "../helpers/e2e.mjs";

// makeEnv 가 가짜 API 주소를 넣으므로 띄워 둔다 (이 파일은 folder 저장소만 쓴다).
await useForge();

test("메시지 언어: 훅 알림·MCP 결과·CLI 가 사용자의 언어를 따르고, 정해지지 않거나 지원하지 않는 언어면 영어", async () => {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-lang-"));
  try {
    const store = path.join(T, "shared");
    // 언어를 고정하지 않은 PC. OS 언어 변수도 지워 둔다 (세션 안에서는 쓰지 않지만, CLI 확인에서 하나씩 넣는다).
    const L = makeEnv(T, "L");
    for (const k of ["TENSEI_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) delete L[k];
    const run = (E, ...args) => sh("tensei.mjs", args, E);
    const hook = (input, E = L) => sh("tensei.mjs", ["hook", "stop"], later(E), JSON.stringify(input));
    const userLine = (content) => line({ type: "user", message: { role: "user", content } });
    const settings = path.join(L.TENSEI_CLAUDE_HOME, "settings.json");
    await run(L, "init", "--machine", "pcL", "--backend", "folder", "--store", store);

    // 영어로 쓰는 세션: 훅 알림은 영어. 도구 결과(한국어가 많아도)와 명령 줄은 보지 않는다.
    const en = transcript(L, "en1", "Please fix the failing upload test");
    fs.appendFileSync(en.transcript_path, userLine([{ type: "tool_result", tool_use_id: "x", content: "한국어로 된 아주 긴 도구 결과 ".repeat(50) }]));
    fs.appendFileSync(en.transcript_path, userLine("<command-name>/tensei:upload</command-name>"));
    assert.match(uploadNotice(await hook(en)), /^✓ tensei: uploaded the conversation so far to the store \(.* · \d+ messages?\)$/);
    // 한국어로 쓰는 세션: 한국어 (코드·경로가 섞여도)
    const ko = transcript(L, "ko1", "`lib/uploader.mjs` 의 테스트가 깨졌어. 고쳐 줘");
    assert.match(uploadNotice(await hook(ko)), /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
    ok("Stop 훅: 이 세션의 최근 요청 언어로 알림 (한국어 / 영어, 도구 결과·명령 줄은 보지 않음)");

    // 사용자가 쓴 요청이 없으면(명령만) 영어
    const none = transcript(L, "n1", "<command-name>/clear</command-name>");
    assert.match(uploadNotice(await hook(none)), /^✓ tensei: uploaded/);
    // Claude Code 의 language 설정이 대화 내용보다 먼저. 지원하지 않는 언어(일본어)면 영어
    fs.writeFileSync(settings, JSON.stringify({ language: "korean" }));
    say(en, "next");
    assert.match(uploadNotice(await hook(en)), /^✓ tensei: 지금까지의 대화를/);
    fs.writeFileSync(settings, JSON.stringify({ language: "japanese" }));
    say(ko, "다음");
    assert.match(uploadNotice(await hook(ko)), /^✓ tensei: uploaded/);
    fs.rmSync(settings);
    ok("Claude Code 의 language 설정을 대화 내용보다 먼저 따름, 지원하지 않는 언어·알 수 없으면 영어");

    // tensei 설정이 가장 먼저 (저장소 설정 전에도 바꿀 수 있다)
    assert.match(await run(L, "config", "--lang", "ko"), /^✓ 메시지 언어: 한국어 \(tensei 설정\)/);
    say(en, "again");
    assert.match(uploadNotice(await hook(en)), /^✓ tensei: 지금까지의 대화를/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(L.TENSEI_HOME, "config.json"), "utf8")).lang, "ko");
    await assert.rejects(run(L, "config", "--lang", "fr"), /ko, en, auto 중 하나/);
    assert.match(await run(L, "config", "--lang", "en"), /^✓ Message language: English \(tensei setting\)/);
    say(ko, "또");
    assert.match(uploadNotice(await hook(ko)), /^✓ tensei: uploaded/);
    assert.match(await run({ ...L, LC_ALL: "en_US.UTF-8" }, "config", "--lang", "auto"), /Message language: English \(auto — OS language\)/);
    assert.equal(JSON.parse(fs.readFileSync(path.join(L.TENSEI_HOME, "config.json"), "utf8")).lang, undefined);
    ok("tensei config --lang ko|en|auto 가 가장 먼저, auto 로 되돌림, 다른 값은 거절");

    // 세션 밖의 CLI: OS·터미널 언어 (LC_ALL > LC_MESSAGES > LANG), 지원하지 않으면 영어
    assert.match(await run({ ...L, LANG: "ko_KR.UTF-8" }, "config"), /^자동 백업: 1시간마다 한 번/);
    assert.match(await run({ ...L, LANG: "ko_KR.UTF-8", LC_ALL: "en_US.UTF-8" }, "config"), /^Automatic backup: every hour, /);
    assert.match(await run({ ...L, LC_ALL: "fr_FR.UTF-8" }, "config"), /^Automatic backup: every hour, /);
    await assert.rejects(run({ ...L, LANG: "en_US.UTF-8" }, "config", "--interval", "5"), /0 \(off\) or 15–1440/);
    ok("CLI: OS·터미널 언어, 지원하지 않는 언어는 영어 (오류 문구도)");

    // MCP: 결과의 message 와 오류가 그 세션의 언어로
    const mcpEnv = { ...L, CLAUDE_PROJECT_DIR: cwdA };
    say(en, "more");
    fs.appendFileSync(en.transcript_path, userLine("upload this now please"));
    const upEn = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "en1" });
    assert.match(upEn.json.message, /^✓ tensei: uploaded the conversation so far/);
    fs.appendFileSync(ko.transcript_path, userLine("지금 올려 줘"));
    const upKo = await mcpCall(mcpEnv, "tensei_upload_session", { sessionId: "ko1" });
    assert.match(upKo.json.message, /^✓ tensei: 지금까지의 대화를 저장소에 올렸습니다/);
    // 세션 ID 없는 도구는 이 프로젝트 폴더에서 가장 최근 대화(방금 한국어로 쓴 ko1)의 언어로
    const nf = await mcpCall(mcpEnv, "tensei_list_sessions", { machine: "nope" });
    assert.ok(nf.isError);
    assert.match(nf.text, /'nope' 의 세션이 저장소에 없습니다/);
    fs.appendFileSync(en.transcript_path, userLine("show sessions from nope"));
    const nfEn = await mcpCall(mcpEnv, "tensei_list_sessions", { machine: "nope" });
    assert.match(nfEn.text, /The store has no sessions from 'nope'/);
    ok("MCP: 결과의 message 와 오류를 그 세션의 언어로");

    // tensei status 에 메시지 언어와 그 까닭
    const st = JSON.parse(await run({ ...L, LANG: "en_US.UTF-8" }, "status"));
    assert.deepEqual([st.lang.setting, st.lang.lang, st.lang.source], ["auto", "en", "os"]);
  } finally {
    cleanup(T);
  }
});
