import "../helpers/unit-env.mjs";
import { test } from "node:test";
import fs from "node:fs";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { shownTitle } from "../../lib/core.mjs";
import { MESSAGES, describe, normalizeLang, recentPrompts, resolveLang, setLang, t, textLang } from "../../lib/i18n.mjs";
import { coded } from "../../lib/errors.mjs";
import { uploadMessage } from "../../lib/uploader.mjs";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 메시지 언어 ----------
test("메시지 언어", async () => {
  // 문구 사전: 두 언어의 key 가 같고, 빠진 key 는 영어로, 없는 key 는 key 그대로. 던지지 않는다.
  assert.deepEqual(Object.keys(MESSAGES.ko).sort(), Object.keys(MESSAGES.en).sort(), "언어마다 key 가 같아야 함");
  MESSAGES.ko["test.onlyEn"] = undefined;
  MESSAGES.en["test.onlyEn"] = "only {x}";
  MESSAGES.ko["test.broken"] = () => {
    throw new Error("x");
  };
  MESSAGES.en["test.broken"] = "fallback";
  assert.equal(t("test.onlyEn", { x: "en" }, "ko"), "only en");
  assert.equal(t("test.broken", {}, "ko"), "fallback");
  assert.equal(t("no.such.key", {}, "ko"), "no.such.key");
  assert.equal(t("interval.hours", { n: 2 }, "fr"), "every 2 hours", "지원하지 않는 언어는 영어");
  assert.equal(t("upload.named", null, "en"), " · title '{title}'", "값이 없으면 자리 그대로");
  for (const k of ["test.onlyEn", "test.broken"]) delete MESSAGES.ko[k], delete MESSAGES.en[k];
  // 모든 문구가 빈 값으로도 던지지 않고 글자를 낸다
  for (const lang of ["en", "ko"]) for (const k of Object.keys(MESSAGES.en)) assert.equal(typeof t(k, {}, lang), "string");
  assert.equal(t("interval.hours", { n: 1 }, "en"), "every hour");
  assert.equal(t("age.minutes", { n: 1 }, "en"), "1 minute ago");
  assert.equal(t("age.minutes", { n: 5 }, "ko"), "5분 전");

  for (const [v, want] of [["ko", "ko"], ["ko-KR", "ko"], ["ko_KR.UTF-8", "ko"], ["Korean", "ko"], ["한국어", "ko"], ["en", "en"], ["en_US.UTF-8", "en"], ["English", "en"], ["japanese", null], ["fr-FR", null], ["", null], [undefined, null], ["kor", null]]) {
    assert.equal(normalizeLang(v), want, String(v));
  }

  // 오류는 문구 열쇠를 남겨, 다른 언어로 다시 만들 수 있다 (백그라운드 업로드의 오류를 다음 턴의 훅이 알릴 때)
  const e = coded("TITLE_TOO_LONG", "err.titleTooLong", { max: 80 });
  assert.equal(e.message, "제목은 80자까지 쓸 수 있습니다.");
  assert.deepEqual(e.params, { max: 80 }, "대시보드로 가는 params 는 그대로");
  setLang("en");
  assert.equal(describe(e), "A title can be at most 80 characters.");
  assert.equal(describe(new Error("plain")), "plain");
  // 직접 올리기 결과 한 줄: 결과에 남은 열쇠로 지금 언어의 문구를
  const cfg = { backend: "folder", store: os.tmpdir() };
  assert.match(uploadMessage(cfg, "s1", { status: "uploaded", written: 2, label: "L", meta: { messages: 1 } }, "T"), /^✓ tensei: uploaded the conversation so far to the store \(L · 1 message · title 'T'\)$/);
  assert.match(uploadMessage(cfg, "s1", { status: "error", message: "제목은 80자까지 쓸 수 있습니다.", msg: e.msg }), /^tensei: backup failed — A title can be at most 80 characters\. \(log: /);
  assert.match(uploadMessage(cfg, "s1", { status: "machine-deleted", message: "x", msg: { key: "help.machineDeleted", params: { machine: "pcA" } } }), /^⚠ tensei: This PC's backups were deleted/);
  // 제목 없음: 저장소에는 "(제목 없음)" 그대로, 보여 줄 때만 지금 언어로 (예전 인덱스에는 titleSource 가 없다)
  assert.equal(shownTitle({ title: "(제목 없음)", titleSource: "none" }), "(no title)");
  assert.equal(shownTitle({ title: "(제목 없음)" }), "(no title)");
  assert.equal(shownTitle({ title: "로그인 버그", titleSource: "rename" }), "로그인 버그");
  setLang("ko");
  assert.equal(shownTitle({ title: "(제목 없음)", titleSource: "none" }), "(제목 없음)");
  assert.match(uploadMessage(cfg, "s1", { status: "error", message: "x", msg: e.msg }), /^tensei: 백업 실패 — 제목은 80자까지/);
  delete process.env.TENSEI_LANG;
  setLang("ko");

  // 글의 언어: 한글이 많으면 한국어 (코드·경로·주소는 빼고 센다), 아니면 영어, 글자가 없으면 모름
  assert.equal(textLang(["이 테스트를 고쳐 줘"]), "ko");
  assert.equal(textLang(["`lib/uploader.mjs` 의 hookStop 함수 고쳐 줘"]), "ko");
  assert.equal(textLang(["C:\\Users\\me\\project\\src\\index.ts 열어 봐"]), "ko");
  assert.equal(textLang(["Please fix the failing test"]), "en");
  assert.equal(textLang(["fix this:\n```\nconst 한글 = '안녕하세요 반갑습니다 여러분';\n```"]), "en", "코드 블록 안의 한글은 세지 않음");
  assert.equal(textLang(["1234 !!", ""]), null);

  // 대화 기록: 사용자가 직접 쓴 요청만, 끝에서부터. 도구 결과·메타·명령 줄은 건너뛴다. 큰 도구 결과 줄이 있어도 끝부분만 읽는다.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-lang-unit-"));
  try {
    const L = (o) => JSON.stringify(o) + "\n";
    const user = (content, extra = {}) => L({ type: "user", message: { role: "user", content }, ...extra });
    const tr = path.join(dir, "s.jsonl");
    fs.writeFileSync(
      tr,
      user("첫 요청은 한국어") +
        user([{ type: "tool_result", tool_use_id: "a", content: "English tool output ".repeat(20000) }]) +
        L({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Sure, I will do it in English" }] } }) +
        user("Caveat: the messages below were generated by the user while running local commands.", { isMeta: true }) +
        user("<command-name>/tensei:upload</command-name>") +
        user([{ type: "text", text: "두 번째 요청" }]) +
        user("[Request interrupted by user]"),
    );
    assert.deepEqual(recentPrompts(tr), ["두 번째 요청", "첫 요청은 한국어"]);
    const claudeHome = path.join(dir, "claude");
    const cwd = path.join(dir, "proj");
    fs.mkdirSync(path.join(cwd, ".claude"), { recursive: true });
    fs.mkdirSync(claudeHome, { recursive: true });
    const managed = path.join(dir, "managed.json");
    const base = { claudeHome, cwd, transcriptPath: tr, session: true };
    const env = { ...process.env };
    process.env.TENSEI_MANAGED_SETTINGS = managed;
    for (const k of ["TENSEI_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) delete process.env[k];
    try {
      const r = (o = {}) => {
        const x = resolveLang({ ...base, ...o });
        return `${x.lang}:${x.source}`;
      };
      // 3. 대화 기록
      assert.equal(r(), "ko:transcript");
      const enTr = path.join(dir, "e.jsonl");
      fs.writeFileSync(enTr, user("첫 요청은 한국어였지만") + user("now I write in English, please continue") + user("and keep going with the refactor"));
      assert.equal(r({ transcriptPath: enTr }), "en:transcript", "최근 요청이 영어면 영어");
      // 대화 기록이 없거나 사용자가 쓴 요청이 없으면: 세션 안(훅·MCP)은 영어, 세션 밖 CLI 는 OS 언어
      const cmdOnly = path.join(dir, "c.jsonl");
      fs.writeFileSync(cmdOnly, user("<command-name>/clear</command-name>"));
      process.env.LANG = "ko_KR.UTF-8";
      assert.equal(r({ transcriptPath: cmdOnly }), "en:default");
      assert.equal(r({ transcriptPath: path.join(dir, "none.jsonl") }), "en:default");
      // 4. OS 언어: LC_ALL > LC_MESSAGES > LANG, C·POSIX 는 건너뜀, 지원하지 않으면 영어
      assert.equal(r({ transcriptPath: null, session: false }), "ko:os");
      process.env.LC_MESSAGES = "en_US.UTF-8";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os");
      process.env.LC_ALL = "ja_JP.UTF-8";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os", "지원하지 않는 OS 언어는 영어");
      process.env.LC_ALL = "C";
      assert.equal(r({ transcriptPath: null, session: false }), "en:os", "C 는 건너뛰고 LC_MESSAGES");
      for (const k of ["LC_ALL", "LC_MESSAGES", "LANG"]) delete process.env[k];
      // 2. Claude Code 의 language: 사용자 < 프로젝트 < 프로젝트 로컬 < 관리 설정. 대화 기록보다 먼저. 지원하지 않는 언어는 영어.
      fs.writeFileSync(path.join(claudeHome, "settings.json"), JSON.stringify({ language: "english" }));
      assert.equal(r(), "en:claude", "사용자 설정의 language 가 대화 내용보다 먼저");
      fs.writeFileSync(path.join(cwd, ".claude", "settings.json"), JSON.stringify({ language: "Korean" }));
      assert.equal(r(), "ko:claude", "프로젝트 설정이 사용자 설정보다 먼저");
      fs.writeFileSync(path.join(cwd, ".claude", "settings.local.json"), JSON.stringify({ language: "japanese" }));
      assert.equal(r(), "en:claude", "프로젝트 로컬 설정이 먼저, 지원하지 않는 언어는 영어");
      fs.writeFileSync(managed, JSON.stringify({ language: "한국어" }));
      assert.equal(r(), "ko:claude", "관리 설정이 가장 먼저");
      fs.writeFileSync(managed, "{ 깨진 JSON");
      assert.equal(r(), "en:claude", "읽지 못하는 설정 파일은 건너뜀");
      // 1. tensei 설정, 0. TENSEI_LANG
      assert.equal(r({ setting: "ko" }), "ko:config");
      assert.equal(r({ setting: "auto" }), "en:claude");
      process.env.TENSEI_LANG = "en";
      assert.equal(r({ setting: "ko" }), "en:env");
      process.env.TENSEI_LANG = "fr";
      assert.equal(r({ setting: "ko" }), "ko:config", "알 수 없는 TENSEI_LANG 은 건너뜀");
    } finally {
      for (const k of ["TENSEI_MANAGED_SETTINGS", "TENSEI_LANG", "LC_ALL", "LC_MESSAGES", "LANG"]) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  process.env.TENSEI_LANG = "ko";
  ok("메시지 언어: tensei 설정 → Claude Code language → 최근 요청(한글이 많으면 한국어) → OS 언어(CLI 만) → 영어, 빠진 문구는 영어로");
});
