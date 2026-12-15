// 대화 기록 읽기, 세션 제목, 대화 미리보기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import { coded } from "../errors.mjs";
import { t as tx } from "../i18n.mjs";
import { checkName } from "./config.mjs";
import { brotliFormat, CHUNK, readChunk } from "./format.mjs";
import { open } from "./keys.mjs";
import { hasOwn, readIndex } from "./records.mjs";

// ---------- 경로 ----------

// Claude Code 는 작업 경로의 영문·숫자 외 문자를 모두 '-' 로 바꿔 프로젝트 폴더 이름을 만든다.
// 예: C:\Users\A\proj → C--Users-A-proj
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

// ---------- 대화 기록 읽기 ----------

// 제목이 될 것이 없을 때 인덱스에 적는 표시. 저장소에는 늘 이 글자로 남기고(예전 인덱스와 견줄 때 쓴다), 보여 줄 때는 shownTitle 로 지금 언어로 바꾼다.
export const NO_TITLE = "(제목 없음)";

export const TITLE_MAX = 80;

// 목록에 보일 제목 (CLI·MCP). 제목이 없으면(titleSource "none", 예전 인덱스의 "(제목 없음)") 지금 언어의 "(no title)" / "(제목 없음)".
// 대시보드는 같은 경우를 화면 언어로 따로 보여 준다.
export const shownTitle = (s) => (!s?.title || s.titleSource === "none" || s.title === NO_TITLE ? tx("title.none") : s.title);

// 첫 요청 (0.1 부터 쓰던 제목). 명령(<command-name> 등)으로 시작하는 줄은 건너뛴다. 없으면 null.
function firstMessageTitle(text) {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.type !== "user" || o.message?.role !== "user") continue;
    const c = o.message.content;
    const s = typeof c === "string" ? c : Array.isArray(c) ? c.find((p) => p?.type === "text")?.text : null;
    if (s && !s.trimStart().startsWith("<")) return s.replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
  }
  return null;
}

// 사용자가 붙인 세션 제목 (/tensei:upload [제목], `tensei upload --title`, 대시보드의 제목 바꾸기). 줄바꿈·제어 문자는 빼고 80자까지. 비면 null.
export function cleanTitle(v) {
  if (typeof v !== "string") return null;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, TITLE_MAX);
  return s || null;
}

// ---------- 세션 제목 ----------
//
// 인덱스의 title 은 목록에 보일 제목, titleSource 는 그 제목이 어디서 왔는지다. 앞의 것이 있으면 앞의 것을 쓴다.
//   tensei        사용자가 tensei 로 붙인 제목 (/tensei:upload <제목>, `tensei upload --title`, 대시보드). 다음 백업에서도 그대로 간다.
//   rename        Claude Code 의 /rename (대화 기록의 {"type":"custom-title","customTitle":...}, 마지막 것)
//   ai            Claude Code 가 지어 준 제목 ({"type":"ai-title","aiTitle":...}, 마지막 것)
//   summary       예전 Claude Code 의 요약 ({"type":"summary","summary":...}, 마지막 것)
//   first-message 첫 요청
//   none          제목이 될 것이 없다 ("(제목 없음)")
// tensei 가 아닌 제목은 백업할 때마다 대화 기록에서 다시 정한다 (/rename 을 나중에 해도 다음 백업에 반영된다).
// 0.1 과 그 뒤 titleSource 가 없던 인덱스: 0.1 의 제목은 늘 첫 요청이었으므로, 첫 요청과 다른 제목은 사용자가 붙인 것으로 보고 남긴다.
export const TITLE_SOURCES = ["tensei", "rename", "ai", "summary", "first-message", "none"];

const TITLE_ENTRIES = [
  ["custom-title", "customTitle", "rename"],
  ["ai-title", "aiTitle", "ai"],
  ["summary", "summary", "summary"],
];

const TITLE_LINE = /"type":"(custom-title|ai-title|summary)"/;

// 대화 기록에서 Claude Code 가 적어 둔 제목을 찾는다. 반환: { title, source }
// 이어서 시작한(fork) 대화에는 원래 세션의 제목 줄이 복사돼 있으므로, 이 세션 ID 로 적힌 줄을 먼저 쓴다.
export function transcriptTitle(text, sessionId) {
  const found = {};
  for (const line of text.split("\n")) {
    const m = TITLE_LINE.exec(line);
    if (!m) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    const entry = TITLE_ENTRIES.find(([type]) => type === o?.type);
    const v = entry && cleanTitle(o[entry[1]]);
    if (!v) continue;
    const slot = (found[o.type] ??= {});
    slot.any = v;
    if (!o.sessionId || o.sessionId === sessionId) slot.own = v;
  }
  for (const [type, , source] of TITLE_ENTRIES) {
    const v = found[type]?.own ?? found[type]?.any;
    if (v) return { title: v, source };
  }
  const first = firstMessageTitle(text);
  return first ? { title: first, source: "first-message" } : { title: NO_TITLE, source: "none" };
}

// 예전에 정해진 제목 가운데 다음 백업에서도 남길 것 (사용자가 붙인 제목). 없으면 null.
function keptTitle(old, text) {
  if (!old?.title) return null;
  if (old.titleSource) return old.titleSource === "tensei" ? cleanTitle(old.title) : null;
  // titleSource 가 없는 예전 인덱스: 첫 요청과 같거나 "(제목 없음)" 이면 자동 제목이었다.
  return old.title === NO_TITLE || old.title === firstMessageTitle(text) ? null : cleanTitle(old.title);
}

// 인덱스에 적을 { title, titleSource }. explicit: 이번에 사용자가 붙인 제목 (없으면 null)
export function resolveTitle(explicit, old, text, sessionId) {
  const kept = cleanTitle(explicit) ?? keptTitle(old, text);
  if (kept) return { title: kept, titleSource: "tensei" };
  const t = transcriptTitle(text, sessionId);
  return { title: t.title, titleSource: t.source };
}

// 훅 입력 없이 올릴 때(`tensei upload <세션 ID>`) 작업 폴더를 대화 기록에서 찾는다.
export function extractCwd(text) {
  for (const line of text.split("\n")) {
    if (!line.includes('"cwd"')) continue;
    try {
      const o = JSON.parse(line);
      if (typeof o.cwd === "string" && o.cwd) return o.cwd;
    } catch {
      /* 무시 */
    }
  }
  return null;
}

export function countMessages(text) {
  let n = 0;
  for (const line of text.split("\n")) if (line.includes('"type":"user"') || line.includes('"type":"assistant"')) n++;
  return n;
}

// ---------- 대화 미리보기 ----------
//
// 대시보드 세션 상세의 '마지막 대화'. 대화 기록(JSONL)에서 사람이 쓴 말과 Claude 의 답·도구 사용만 골라 최근 것 몇 개를 돌려준다.
// 도구 결과·생각(thinking)·서브에이전트(isSidechain)·<system-reminder> 같은 태그 글은 뺀다. 이어지는 Claude 줄(블록마다 한 줄)은 한 차례로 묶는다.
// partial: 앞이 잘린 글(조각·파일 끝부분)이면 첫 줄은 반쪽일 수 있어 버린다.
export const PREVIEW_TURNS = 12;

const PREVIEW_TEXT_MAX = 1200;

const PREVIEW_TOOLS_MAX = 8;

const TOOL_DETAIL_KEYS = ["command", "file_path", "notebook_path", "path", "pattern", "url", "query", "description", "prompt", "skill"];

const PATH_KEYS = new Set(["file_path", "notebook_path", "path"]);

const clip = (v, n) => (v.length > n ? `${v.slice(0, n).trimEnd()}…` : v);

const isTagText = (v) => v.trimStart().startsWith("<");

function toolDetail(input) {
  if (!input || typeof input !== "object") return "";
  const key = TOOL_DETAIL_KEYS.find((k) => typeof input[k] === "string" && input[k].trim());
  if (!key) return "";
  const v = input[key].replace(/\s+/g, " ").trim();
  return clip(PATH_KEYS.has(key) ? v.split(/[\\/]/).filter(Boolean).pop() || v : v, 80);
}

export function previewTurns(text, { partial = false, limit = PREVIEW_TURNS } = {}) {
  const lines = text.split("\n");
  if (partial) lines.shift();
  const turns = [];
  for (const line of lines) {
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if ((o.type !== "user" && o.type !== "assistant") || o.isSidechain || o.isMeta) continue;
    const c = o.message?.content;
    const blocks = typeof c === "string" ? [{ type: "text", text: c }] : Array.isArray(c) ? c : [];
    if (o.type === "user") {
      const said = blocks
        .filter((b) => b?.type === "text" && typeof b.text === "string" && b.text.trim() && !isTagText(b.text))
        .map((b) => b.text.trim())
        .join("\n\n");
      if (said) turns.push({ role: "user", text: clip(said, PREVIEW_TEXT_MAX), tools: [], at: o.timestamp ?? null });
      continue;
    }
    let last = turns.at(-1);
    for (const b of blocks) {
      const isText = b?.type === "text" && typeof b.text === "string" && b.text.trim();
      const isTool = b?.type === "tool_use" && typeof b.name === "string";
      if (!isText && !isTool) continue;
      if (last?.role !== "assistant") {
        last = { role: "assistant", text: "", tools: [], at: o.timestamp ?? null };
        turns.push(last);
      }
      if (isText) last.text = clip(last.text ? `${last.text}\n\n${b.text.trim()}` : b.text.trim(), PREVIEW_TEXT_MAX);
      else if (last.tools.length < PREVIEW_TOOLS_MAX) last.tools.push({ name: clip(b.name, 40), detail: toolDetail(b.input) });
      last.at = o.timestamp ?? last.at;
    }
  }
  return turns.slice(-limit);
}

// 저장소에 올라간 세션의 미리보기. 원문 전체를 받지 않으려고 끝의 조각(256KB)부터 읽고, 차례가 모자라면 하나씩 앞으로 넓힌다 (4개까지).
export async function previewSession(cfg, { machine, sessionId }) {
  checkName(machine, "machine");
  checkName(sessionId, "session");
  const { store, root } = await open(cfg);
  const index = await readIndex(cfg, store, root, machine);
  const meta = hasOwn(index.sessions, sessionId) ? index.sessions[sessionId] : null;
  if (!meta) throw coded("SESSION_NOT_FOUND", "err.sessionNotFound", { machine, sessionId });
  const parts = Math.max(1, meta.parts || 1);
  const got = new Map();
  const packs = new Map();
  let turns = [];
  for (let span = 1; span <= Math.min(4, parts); span++) {
    const from = parts - span;
    const p = await readChunk(cfg, store, root, machine, { ...meta, sessionId }, from, packs);
    if (!p) throw coded("CHUNK_MISSING", "err.chunkMissing", { index: from });
    got.set(from, p);
    let raw = Buffer.concat([...Array(span).keys()].map((k) => got.get(from + k)));
    // 새 형식은 인덱스의 bytes 가 올린 원문 크기다. 인덱스 뒤에 조각만 더 자랐으면 인덱스 시점까지만 쓴다 (restore 와 같다).
    if (brotliFormat(meta.chunkFormat) && typeof meta.bytes === "number") raw = raw.subarray(0, Math.max(0, meta.bytes - from * CHUNK));
    turns = previewTurns(raw.toString("utf8"), { partial: from > 0 });
    if (turns.length >= PREVIEW_TURNS) break;
  }
  return { turns, source: "store", messages: meta.messages ?? null, updatedAt: meta.updatedAt ?? null };
}

// 이 PC의 대화 기록 파일로 만든 미리보기 (저장소보다 새롭다). 끝의 1MB 만 읽는다.
export function previewLocalFile(file) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 4 * CHUNK);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    return { turns: previewTurns(buf.toString("utf8"), { partial: size > len }), source: "local" };
  } finally {
    fs.closeSync(fd);
  }
}
