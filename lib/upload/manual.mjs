// 직접 올리기, 큰 세션과 자동 백업에서 빼기
// lib/uploader.mjs 에서 나눈 파일. 전체 구조는 lib/uploader.mjs 머리말 참고.

import fs from "node:fs";
import path from "node:path";
import * as core from "../core.mjs";
import { coded, msgError } from "../errors.mjs";
import { describe, t } from "../i18n.mjs";
import { logPath, queueDir } from "../env.mjs";
import { sameFile, seenFile, sessionKey, validId, writeMarker } from "./common.mjs";
import { enqueue, localTranscripts, orphans, pendingEntries } from "./queue.mjs";
import { clockLabel } from "./schedule.mjs";
import { runWorker } from "./worker.mjs";

// ---------- 직접 올리기 ----------

// `tensei upload`, 대시보드의 '지금 올리기', /tensei:upload 가 함께 쓴다. 간격과 상관없이 바로 올리고 끝날 때까지 기다린다.
//   sessionId 가 있으면 그 세션을 (이 PC의 Claude Code 기록에서 찾는다), 없으면 대기열에 남은 변경을 모두 올린다.
//   대기열에 남은 다른 세션의 변경도 같은 커밋에 함께 넣는다 (커밋 수를 줄이려고).
//   자동 백업 간격은 바꾸지 않는다. 다만 커밋 사이 1분 간격은 지킨다 (그 사이 누른 것은 함께 올라간다).
//   title: 그 세션에 붙일 제목 (세션 하나를 올릴 때만). 대화가 그대로여도 제목은 저장소에 쓴다.
//   announce: 결과를 호출한 쪽이 바로 보여 준다 (/tensei:upload). 다음 턴의 Stop 훅이 같은 결과를 또 알리지 않게 한다.
// 반환: { results: [{ sessionId, result }], nothing?: true, noClaude?: true, deferredUntil? }
//   noClaude: 올릴 것이 없는데, 이 기기에 Claude Code 대화 폴더(<claudeHome>/projects)부터 없다 (Claude Code 를 쓰지 않은 기기)
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {{ sessionId?: string | null, transcriptPath?: string | null, cwd?: string | null, title?: string | null, announce?: boolean, onProgress?: (p: any) => void, onResult?: (p: any) => void, onWait?: (p: any) => void }} [opts]
 * @returns {Promise<import("../types.mjs").UploadRun>}
 */
export async function uploadNow(cfg, { sessionId, transcriptPath, cwd, title, announce, onProgress, onResult, onWait } = {}) {
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfiguredInit");
  if (title != null && !sessionId) throw msgError("err.titleNeedsSession");
  let at = null, file = null;
  if (sessionId) {
    if (!validId(sessionId)) throw coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: sessionId });
    file = transcriptPath || findTranscript(cfg, sessionId);
    if (!file) throw coded("TRANSCRIPT_NOT_FOUND", "err.transcriptNotFound", { sessionId });
    // 세션 하나를 일부러 올린다: 저장소에서 지운 세션이어도 다시 올린다 (revive)
    at = enqueue({ sessionId, transcriptPath: file, cwd, want: "manual", title, revive: true });
  } else {
    const pend = pendingEntries(cfg);
    if (!pend.length && !orphans().length) {
      const noClaude = !fs.existsSync(path.join(cfg.claudeHome, "projects"));
      return { results: [], nothing: true, ...(noClaude ? { noClaude: true } : {}) };
    }
    // 남은 변경을 모두 바로 올려 달라고 표시한다.
    for (const e of pend) enqueue({ ...e, want: "manual" });
  }
  // 세션 하나를 골랐으면 그 세션만 올린다. 대기열의 다른 세션은 다음 자동 백업 때 올라간다.
  const r = await runWorker({ wait: 30 * 60 * 1000, only: sessionId ?? null, onProgress, onResult, onWait });
  if (r.busy) throw coded("UPLOAD_BUSY", "err.uploadBusy");
  // 기다리는 사이 다른 업로드 프로세스가 이 세션을 대신 올렸으면 그 결과를 알린다.
  if (sessionId && !r.results.some((x) => x.sessionId === sessionId)) {
    const p = core.loadProgress(sessionKey(cfg, sessionId));
    const s = sessionStatus(cfg, sessionId, file);
    const result = s.uploaded
      ? { status: "unchanged" }
      : (p?.doneFor?.reqAt ?? -1) >= at && p?.last
        ? { status: p.last.status, message: p.last.message, ...(p.last.msg ? { msg: p.last.msg } : {}) }
        : r.deferredUntil
          ? pendingResult("upload.deferredRate", { time: clockLabel(new Date(r.deferredUntil).toISOString()) })
          : pendingResult("upload.notYet");
    r.results.push({ sessionId, result });
    onResult?.({ sessionId, result });
  }
  if (sessionId && announce) {
    // 이미 알린 결과다. 같은 커밋에 함께 올라간 다른 세션의 알림은 그대로 둔다 (그 세션에서는 아직 못 봤다).
    const last = core.loadProgress(sessionKey(cfg, sessionId))?.last;
    if (last) writeMarker(seenFile(sessionKey(cfg, sessionId)), last.id);
  }
  return r;
}

// /tensei:upload (MCP 도구 tensei_upload_session): 지금 이 대화를 바로 올리고 알릴 한 줄을 돌려준다.
// 세션은 스킬이 넘겨준 세션 ID(${CLAUDE_SESSION_ID})로 찾는다. 못 받았을 때만(예전 Claude Code 라 치환이 안 됐거나 형식이 틀림)
// 이 프로젝트 폴더(CLAUDE_PROJECT_DIR)의 Claude Code 기록에서 가장 최근에 바뀐 대화를 쓴다. /tensei:upload 를 입력한 바로 그 대화가
// 방금 기록됐으므로 거의 늘 맞지만, 같은 폴더에서 세션 여러 개를 동시에 쓰면 다른 세션일 수 있어 결과에 그렇게 적는다.
// 형식이 맞는 세션 ID 인데 기록이 없으면 다른 대화를 올리지 않고 오류로 알린다 (제목까지 엉뚱한 대화에 붙지 않게).
// 반환: { sessionId, status, message, found: "session-id" | "latest-in-project", title? }
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {{ sessionId?: string | null, title?: string | null, projectDir?: string | null, onWait?: (p: any) => void }} [opts]
 */
export async function uploadCurrent(cfg, { sessionId, title, projectDir, onWait } = {}) {
  let id = validId(sessionId) ? sessionId : null;
  let file = id ? findTranscript(cfg, id) : null;
  let found = "session-id";
  if (id && !file) throw coded("TRANSCRIPT_NOT_FOUND", "err.transcriptNotFound", { sessionId: id });
  if (!file) {
    const cur = latestTranscript(cfg, projectDir);
    if (!cur) {
      throw msgError("err.noCurrentSession");
    }
    ({ sessionId: id, transcriptPath: file } = cur);
    found = "latest-in-project";
  }
  const named = core.cleanTitle(title);
  const r = await uploadNow(cfg, { sessionId: id, transcriptPath: file, title: named ?? undefined, announce: true, onWait });
  const result = r.results.find((x) => x.sessionId === id)?.result ?? pendingResult("upload.notYet");
  let message = uploadMessage(cfg, id, result, named);
  if (found === "latest-in-project") message += t("upload.latestNote", { sessionId: id });
  return { sessionId: id, status: result.status, message, found, ...(named ? { title: named } : {}) };
}

// 그 프로젝트 폴더의 Claude Code 기록 가운데 가장 최근에 바뀐 대화. 없으면 null.
export function latestTranscript(cfg, projectDir) {
  if (!projectDir) return null;
  const dir = path.join(cfg.claudeHome, "projects", core.encodeProjectDir(projectDir));
  let best = null;
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return null;
  }
  for (const f of names) {
    const sessionId = f.slice(0, -".jsonl".length);
    if (!validId(sessionId)) continue;
    try {
      const st = fs.statSync(path.join(dir, f));
      if (st.isFile() && (!best || st.mtimeMs > best.mtimeMs)) best = { sessionId, transcriptPath: path.join(dir, f), mtimeMs: st.mtimeMs };
    } catch {
      /* 그 사이 지워짐 */
    }
  }
  return best && { sessionId: best.sessionId, transcriptPath: best.transcriptPath };
}

// 직접 올린 결과를 알릴 한 줄. Stop 훅의 알림과 같은 말을 쓴다. 저장소 이름과 메시지 수만 들어간다 (키·토큰은 없다).
export function uploadMessage(cfg, sessionId, r, title) {
  const named = title ? t("upload.named", { title }) : "";
  const m = { label: r.label, messages: r.meta?.messages, named };
  switch (r.status) {
    case "uploaded":
      // 저장소에서 지웠던 세션을 일부러 다시 올렸다 (삭제 기록에서 빠졌다)
      if (r.revived) return t("upload.revived", m);
      if (r.written) return t("upload.uploaded", m);
      // 대화는 그대로인데 제목만 바뀌어 커밋한 경우
      if (r.committed && title) return t("upload.titleOnly", m);
      return t("upload.already", m);
    case "unchanged":
      return t("upload.alreadyLabel", { label: core.openStore(cfg).label, named });
    case "held-elsewhere":
      return t("upload.held", { holder: r.baton.holder, sessionId });
    case "key-changed":
      return t("hook.warn", { message: describe(r) });
    case "no-transcript":
      return t("upload.noTranscript", { sessionId });
    case "deleted":
      return t("hook.warn", { message: core.sessionDeletedHelp() });
    case "machine-deleted":
      return t("hook.warn", { message: describe(r) });
    case "pending":
      return t("upload.pending", { message: describe(r) });
    default:
      return t("upload.failed", { message: r.message || r.msg ? describe(r) : t("upload.failedDefault"), log: logPath() });
  }
}

// 아직 올라가지 않은 결과 (문구는 알릴 때의 언어로 다시 만들 수 있게 열쇠도 남긴다)
function pendingResult(key, params) {
  return { status: "pending", message: t(key, params), msg: { key, params: params ?? {} } };
}

// 이 PC의 Claude Code 기록에서 세션 파일을 찾는다.
export function findTranscript(cfg, sessionId) {
  if (!validId(sessionId)) return null;
  const projects = path.join(cfg.claudeHome, "projects");
  let dirs = [];
  try {
    dirs = fs.readdirSync(projects);
  } catch {
    return null;
  }
  for (const d of dirs) {
    const f = path.join(projects, d, `${sessionId}.jsonl`);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

// 그 세션의 지금 대화 기록이 다 올라가 있는지와, 마지막 업로드 결과
export function sessionStatus(cfg, sessionId, transcriptPath) {
  const sk = sessionKey(cfg, sessionId);
  let uploaded = false;
  try {
    uploaded = sameFile(core.loadState()[sk], fs.statSync(transcriptPath));
  } catch {
    /* 파일 없음 */
  }
  const p = core.loadProgress(sk);
  return { uploaded, last: p?.last ?? null, running: p?.running ?? null };
}

// 이 PC의 Claude Code 대화 기록 가운데 큰 것(core.largeBytes() 이상)과 자동 백업에서 뺀 것. 큰 것부터.
// 반환: { threshold, sessions: [{ sessionId, cwd, title, bytes, uploaded, pending, excluded }] } (대시보드의 '큰 세션')
// threshold: 큰 세션의 기준(바이트). 기본은 TENSEI_LARGE_BYTES (50MB)
export function largeSessions(cfg, { threshold = core.largeBytes() } = {}) {
  const excluded = core.excludedIds();
  const pending = new Set(pendingEntries(cfg).map((e) => e.sessionId));
  const out = [];
  for (const [sessionId, { file }] of localTranscripts(cfg)) {
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (st.size < threshold && !excluded.has(sessionId)) continue;
    out.push({ sessionId, cwd: headCwd(file), title: null, bytes: st.size, uploaded: !core.neverUploaded(cfg, sessionId), pending: pending.has(sessionId), excluded: excluded.has(sessionId) });
  }
  out.sort((a, b) => b.bytes - a.bytes);
  return { threshold, sessions: out };
}

// 대화 기록 앞부분(64KB)에서 작업 폴더를 읽는다. 못 읽으면 null.
function headCwd(file) {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      return core.extractCwd(buf.subarray(0, n).toString("utf8")) ?? null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

// 자동 백업에서 빼거나 다시 넣는다. 다시 넣으면 남은 변경을 다음 자동 백업 때 올리도록 대기열에 적는다.
export function setExcluded(cfg, sessionId, excluded) {
  if (!validId(sessionId)) throw coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: sessionId });
  const r = core.setExcluded(sessionId, excluded);
  if (excluded) fs.rmSync(path.join(queueDir(), `${sessionId}.json`), { force: true });
  else {
    const file = findTranscript(cfg, sessionId);
    if (file && !sameFile(core.loadState()[sessionKey(cfg, sessionId)], fs.statSync(file))) enqueue({ sessionId, transcriptPath: file, cwd: null });
  }
  return r;
}
