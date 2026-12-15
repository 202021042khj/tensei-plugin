// 사용자에게 보이는 문구(훅 알림, 백그라운드 업로드 기록, CLI 출력, MCP 결과·오류)를 고른 언어로.
//
// 문구는 언어마다 한 파일(lib/messages/<언어>.mjs)에 key → 문구로 둔다. 언어를 더하려면 그 파일을 만들고 아래 MESSAGES 와
// normalizeLang 에 이름을 더하면 된다. 문구는 "{이름}" 자리에 값을 넣는 글자이거나, (값, t) => 글자 인 함수다 (복수형 등).
// 어떤 언어에 key 가 없으면 영어 문구를 쓰고, 영어에도 없으면 key 를 그대로 보여 준다. t() 는 절대 던지지 않는다.
//
// 언어 정하기 (resolveLang, 앞의 것이 정해지면 그걸 쓴다):
//   0. TENSEI_LANG 환경 변수 (ko | en). 스크립트·테스트용, 그리고 훅이 띄운 백그라운드 업로드가 훅의 언어를 이어받을 때.
//   1. tensei 설정: `tensei config --lang ko|en|auto` (config.json 의 lang. auto 나 없으면 다음으로)
//   2. Claude Code 의 응답 언어 설정 language (settings.json). 관리 설정 > 프로젝트 로컬 > 프로젝트 > 사용자 순서.
//      Claude Code 는 이 값을 자유 문자열("korean", "japanese" 등)로 받는다. 한국어·영어가 아니면 지원하지 않는 언어라 영어.
//   3. 지금 세션의 대화 기록에서 사용자가 직접 쓴 최근 요청 몇 개 (훅·MCP). 도구 결과·명령·코드는 보지 않는다.
//      한글이 많으면 한국어, 아니면 영어. 대화 기록은 끝부분만 읽는다 (훅은 빨라야 한다).
//   4. OS·터미널 언어 (LC_ALL, LC_MESSAGES, LANG, 그다음 Intl). 세션 밖에서 실행한 CLI 만.
//   5. 영어.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import en from "./messages/en.mjs";
import ko from "./messages/ko.mjs";

export const MESSAGES = { en, ko };
export const SUPPORTED = Object.keys(MESSAGES);
export const DEFAULT_LANG = "en";

let current = null;

// 이 프로세스에서 쓸 언어. 정하지 않았으면 TENSEI_LANG, 그것도 없으면 영어.
export function getLang() {
  return current ?? normalizeLang(process.env.TENSEI_LANG) ?? DEFAULT_LANG;
}

export function setLang(lang) {
  current = SUPPORTED.includes(lang) ? lang : DEFAULT_LANG;
  return current;
}

function render(tpl, p, lang) {
  if (typeof tpl === "function") return String(tpl(p, (k, q) => t(k, q, lang)));
  return String(tpl).replace(/\{(\w+)\}/g, (m, k) => (p[k] === undefined || p[k] === null ? m : String(p[k])));
}

// 문구 하나. 던지지 않는다.
export function t(key, params, lang = getLang()) {
  const p = params && typeof params === "object" ? params : {};
  for (const l of [lang, DEFAULT_LANG]) {
    const tpl = MESSAGES[l]?.[key];
    if (tpl === undefined) continue;
    try {
      return render(tpl, p, l);
    } catch {
      /* 문구 함수가 실패하면 영어로 */
    }
  }
  return String(key);
}

// 오류나 결과를 지금 언어의 문구로. msg: { key, params } (lib/errors.mjs 의 coded 가 붙인다). 없으면 message 그대로.
export function describe(x) {
  if (x?.msg?.key) return t(x.msg.key, x.msg.params);
  return x?.message ?? String(x ?? "");
}

// "ko", "ko-KR", "ko_KR.UTF-8", "korean", "한국어" → "ko". 지원하지 않거나 알 수 없으면 null.
export function normalizeLang(v) {
  if (typeof v !== "string") return null;
  const s = v.trim().toLowerCase();
  if (!s) return null;
  if (/^ko(?:[-_.@]|$)/.test(s) || s.includes("korean") || s.includes("한국")) return "ko";
  if (/^en(?:[-_.@]|$)/.test(s) || s.includes("english") || s.includes("영어")) return "en";
  return null;
}

// ---------- 2. Claude Code 설정의 language ----------

function readLanguage(file) {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"))?.language;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

function managedSettingsPath() {
  if (process.env.TENSEI_MANAGED_SETTINGS !== undefined) return process.env.TENSEI_MANAGED_SETTINGS || null;
  if (process.platform === "win32") return path.join(process.env.ProgramFiles || "C:\\Program Files", "ClaudeCode", "managed-settings.json");
  if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-settings.json";
  return "/etc/claude-code/managed-settings.json";
}

function gitRoot(dir) {
  for (let d = path.resolve(dir), i = 0; i < 64; i++) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  return null;
}

// 반환: Claude Code 에 설정된 language 값(자유 문자열)과 파일. 없으면 null.
/** @param {{ cwd?: string | null, claudeHome?: string | null }} [opts] */
export function claudeLanguage({ cwd, claudeHome } = {}) {
  const files = [managedSettingsPath()];
  if (cwd) {
    const root = gitRoot(cwd);
    // 프로젝트 로컬 설정은 git 저장소의 맨 위에 둔다 (Windows 등에서는 작업 폴더). 둘 다 본다.
    if (root && root !== path.resolve(cwd)) files.push(path.join(root, ".claude", "settings.local.json"));
    files.push(path.join(cwd, ".claude", "settings.local.json"), path.join(cwd, ".claude", "settings.json"));
  }
  const home = claudeHome || process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  files.push(path.join(home, "settings.json"));
  for (const f of files) {
    if (!f) continue;
    const v = readLanguage(f);
    if (v) return { value: v, file: f };
  }
  return null;
}

// ---------- 3. 대화 기록의 최근 요청 ----------

const TAIL_MAX = 2 * 1024 * 1024;
const TAIL_STEP = 128 * 1024;
const PROMPTS = 5;

// 사용자가 직접 쓴 요청이면 그 글을, 아니면 null (도구 결과, Claude Code 가 넣은 메타 줄, 명령, 중단 표시).
function typedPrompt(line) {
  if (!line.includes('"user"')) return null;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (o?.type !== "user" || o.message?.role !== "user" || o.isMeta || o.isCompactSummary || o.toolUseResult !== undefined) return null;
  const c = o.message.content;
  let s = null;
  if (typeof c === "string") s = c;
  else if (Array.isArray(c)) {
    if (c.some((p) => p?.type === "tool_result")) return null;
    s = c.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text).join("\n");
  }
  if (!s) return null;
  const tr = s.trimStart();
  if (tr.startsWith("<") || tr.startsWith("[Request interrupted")) return null;
  return s;
}

// 대화 기록 끝에서부터 사용자가 쓴 요청을 최근 것부터 n 개까지. 큰 도구 결과 줄이 있어도 TAIL_MAX 까지만 읽는다.
export function recentPrompts(file, n = PROMPTS) {
  let fd;
  try {
    fd = fs.openSync(file, "r");
  } catch {
    return [];
  }
  try {
    const size = fs.fstatSync(fd).size;
    const out = [];
    let end = size;
    let carry = Buffer.alloc(0);
    while (end > 0 && size - end < TAIL_MAX && out.length < n) {
      const start = Math.max(0, end - TAIL_STEP);
      const buf = Buffer.alloc(end - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      let data = Buffer.concat([buf, carry]);
      // 맨 앞의 덜 읽은 줄은 다음에 (파일 맨 앞이면 그대로 쓴다)
      let cut = 0;
      if (start > 0) {
        cut = data.indexOf(10);
        if (cut < 0) {
          carry = data;
          end = start;
          continue;
        }
        carry = data.subarray(0, cut);
        data = data.subarray(cut + 1);
      } else carry = Buffer.alloc(0);
      const lines = data.toString("utf8").split("\n");
      for (let i = lines.length - 1; i >= 0 && out.length < n; i--) {
        const p = typedPrompt(lines[i]);
        if (p) out.push(p);
      }
      end = start;
    }
    return out;
  } finally {
    fs.closeSync(fd);
  }
}

// 글의 언어. 코드 블록·인라인 코드·주소·경로는 빼고, 한글 글자 수와 영문 글자 수를 비교한다.
// 한글 한 글자는 영문 몇 글자 몫의 뜻을 담으므로 3배로 센다. 글자가 없으면 null.
export function textLang(texts) {
  let hangul = 0;
  let latin = 0;
  for (const raw of [].concat(texts ?? [])) {
    const s = String(raw)
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/`[^`\n]*`/g, " ")
      .replace(/\b[a-z][\w+.-]*:\/\/\S+/gi, " ")
      .replace(/(?:[A-Za-z]:)?[\\/][^\s]*/g, " ");
    hangul += (s.match(/[\uac00-\ud7a3\u1100-\u11ff\u3130-\u318f]/g) ?? []).length;
    latin += (s.match(/[A-Za-z]/g) ?? []).length;
  }
  if (!hangul && !latin) return null;
  return hangul > 0 && hangul * 3 >= latin ? "ko" : "en";
}

export function transcriptLang(file) {
  if (!file) return null;
  return textLang(recentPrompts(file));
}

// ---------- 4. OS·터미널 언어 ----------

export function osLang() {
  for (const n of ["LC_ALL", "LC_MESSAGES", "LANG"]) {
    const v = process.env[n];
    if (!v || /^(c|posix)([._].*)?$/i.test(v)) continue;
    return { lang: normalizeLang(v) ?? DEFAULT_LANG, source: n };
  }
  try {
    const loc = Intl.DateTimeFormat().resolvedOptions().locale;
    if (loc) return { lang: normalizeLang(loc) ?? DEFAULT_LANG, source: "intl" };
  } catch {
    /* Intl 없음 */
  }
  return null;
}

// ---------- 정하기 ----------

// opts: { setting: config.json 의 lang, cwd, claudeHome, transcriptPath, session: 세션 안(훅·MCP)인지 }
// 반환: { lang, source: "env" | "config" | "claude" | "transcript" | "os" | "default", value? }
/** @param {{ setting?: string | null, cwd?: string | null, claudeHome?: string | null, transcriptPath?: string | null, session?: boolean }} [opts] */
export function resolveLang({ setting, cwd, claudeHome, transcriptPath, session = false } = {}) {
  const env = normalizeLang(process.env.TENSEI_LANG);
  if (env) return { lang: env, source: "env" };
  const conf = normalizeLang(setting);
  if (conf) return { lang: conf, source: "config" };
  const cl = claudeLanguage({ cwd, claudeHome });
  // Claude Code 에 언어가 정해져 있으면 그 언어. 지원하지 않는 언어(일본어 등)면 영어.
  if (cl) return { lang: normalizeLang(cl.value) ?? DEFAULT_LANG, source: "claude", value: cl.value };
  let tl = null;
  try {
    tl = transcriptLang(transcriptPath);
  } catch {
    /* 읽지 못하면 다음으로 */
  }
  if (tl) return { lang: tl, source: "transcript" };
  if (!session) {
    const o = osLang();
    if (o) return { lang: o.lang, source: "os", value: o.source };
  }
  return { lang: DEFAULT_LANG, source: "default" };
}

// 정하고 이 프로세스의 언어로 쓴다.
export function useLang(opts) {
  const r = resolveLang(opts);
  setLang(r.lang);
  return r;
}
