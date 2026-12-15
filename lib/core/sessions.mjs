// 세션·PC 목록, 제목 바꾸기, 이어받기(복원·바통)
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import path from "node:path";
import { openStore } from "../stores.mjs";
import { withLock } from "../local.mjs";
import { coded, msgError } from "../errors.mjs";
import { t as tx } from "../i18n.mjs";
import { machineDeletedHere } from "./backup.mjs";
import { checkName, COMMIT_MESSAGE, isName } from "./config.mjs";
import { at, brotliFormat, FORMAT, mapPool, readChunk, sealFile } from "./format.mjs";
import { assertSameKey, keyContext, open } from "./keys.mjs";
import { readSettings } from "./machine-settings.mjs";
import { pushSessionsFresh } from "./push.mjs";
import { batonOps, cleanDevice, fileGuard, hasOwn, readBaton, readIndex, readIndexFile, retryChanged, setBaton, thisDevice } from "./records.mjs";
import { INDEX_LOCK, loadState, progressFile, sameRoot, stateKey, updateProgress, updateState } from "./state.mjs";
import { followRenameIn, MachineDeletedError, machineGone, readTomb, sessionGone } from "./tombstones.mjs";
import { cleanTitle, encodeProjectDir, NO_TITLE, resolveTitle, TITLE_MAX } from "./transcript.mjs";

// ---------- 목록 ----------

// interval: 그 PC의 자동 백업 간격(분, 0 = 끔). 이 PC는 이 PC의 설정, 다른 PC는 저장소에 적힌 그 PC의 설정 (아래 'PC마다의 백업 설정').
//   저장소에 적힌 것이 없거나 읽지 못하면 null (모름).
// sessions: 그 PC 아래에 보이는 세션 수. 다른 PC로 넘어간 세션은 빼고 센다 (아래 '넘어간 세션'). movedAway: 그렇게 뺀 수.
/**
 * @param {import("../types.mjs").Config} cfg
 * @returns {Promise<import("../types.mjs").MachineEntry[]>}
 */
export async function listMachines(cfg) {
  const { store, root } = await open(cfg);
  // 다른 PC가 이 PC의 이름을 바꿨으면 먼저 받아 쓴다 (isThisMachine 이 새 이름에 붙게). 실패해도 목록은 그대로 보여 준다.
  await followRenameIn(cfg, store, root).catch(() => null);
  const names = await store.list(at(root, "machines"));
  // 한 PC의 기록을 못 읽어도(다른 키로 올린 경우 등) 나머지는 보여 주고, 그 PC에만 이유를 붙인다.
  const list = await Promise.all(
    names.map(async (m) => {
      const isThisMachine = m === cfg.machine;
      const interval = isThisMachine ? cfg.interval : isName(m) ? ((await readSettings(cfg, store, root, m).catch(() => null))?.s?.interval ?? null) : null;
      const base = { machine: m, isThisMachine, interval };
      // platform·home: 이 PC는 지금 값, 다른 PC는 그 PC의 인덱스에 적힌 값 (예전 PC는 null).
      const here = isThisMachine ? thisDevice() : null;
      try {
        const index = await readIndex(cfg, store, root, m);
        return { entry: { ...base, ...(here ?? cleanDevice(index.device)), sessions: Object.keys(index.sessions).length, movedAway: 0 }, index };
      } catch (e) {
        return { entry: { ...base, ...(here ?? cleanDevice(null)), sessions: null, movedAway: 0, error: e.message }, index: null };
      }
    }),
  );
  await countMovedAway(cfg, store, root, list);
  return list.map((x) => x.entry);
}

// ---------- 넘어간 세션 ----------
// 다른 PC(B)가 바통을 가져가 자기 이름 아래로 올리면, 원래 PC(A)의 폴더에는 예전 사본이 그대로 남는다.
// 목록에서는 같은 세션을 한 번만, 바통을 가진 PC 아래에 보여 준다 (저장소의 파일은 건드리지 않는다):
//   - listMachines: 여러 PC의 인덱스에 있는 세션은 바통을 가진 PC 아래에서만 센다. 바통을 가진 PC가 그중에 없으면
//     (아직 올리지 않았거나 바통이 없으면) 가장 최근에 올린(updatedAt) PC 아래에서 센다. 바통은 이런 세션만 읽는다.
//   - listSessions: 바통을 가진 다른 PC가 이미 자기 사본을 올렸으면 movedTo 를 붙인다 (CLI·MCP·대시보드가 숨긴다).
//     아직 올리지 않았으면 그대로 둔다 (그 사본이 아직 유일한 것이다).
async function countMovedAway(cfg, store, root, list) {
  /** @type {Map<string, { m: string, at: string }[]>} */
  const where = new Map();
  for (const { entry, index } of list) {
    if (!index) continue;
    for (const [id, s] of Object.entries(index.sessions)) {
      if (!where.has(id)) where.set(id, []);
      where.get(id).push({ m: entry.machine, at: String(s?.updatedAt ?? "") });
    }
  }
  const shared = [...where].filter(([, ms]) => ms.length > 1);
  if (!shared.length) return;
  const byName = new Map(list.map((x) => [x.entry.machine, x.entry]));
  await mapPool(shared, 6, async ([id, ms]) => {
    const holder = (await readBaton(cfg, store, root, id).catch(() => null))?.holder;
    const keep = ms.some((x) => x.m === holder) ? holder : ms.reduce((a, b) => (b.at > a.at ? b : a)).m;
    for (const { m } of ms) {
      if (m === keep) continue;
      const e = byName.get(m);
      e.sessions -= 1;
      e.movedAway += 1;
    }
  });
}

// 그 PC 인덱스의 세션들 (최근 것부터 limit 개). holder: 바통을 가진 PC (바통이 없으면 그 PC).
// 위 '넘어간 세션' 참고: movedTo 는 바통을 가진 다른 PC가 이미 자기 사본을 올렸을 때만,
// from 은 이 목록의 PC가 바통을 가졌고 바통이 넘어온 PC가 이 PC가 아닐 때만 붙는다 (B 의 목록에서 from: "A").
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {string} machine
 * @param {{ limit?: number }} [opts]
 * @returns {Promise<import("../types.mjs").SessionListItem[]>}
 */
export async function listSessions(cfg, machine, { limit = 20 } = {}) {
  checkName(machine, "machine");
  const { store, root } = await open(cfg);
  const index = await readIndex(cfg, store, root, machine);
  const all = Object.values(index.sessions);
  if (!all.length) {
    const names = await store.list(at(root, "machines"));
    if (!names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNoSessions", { machine, machines: names });
  }
  all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const top = all.slice(0, limit);
  const batons = await Promise.all(top.map((s) => readBaton(cfg, store, root, s.sessionId)));
  // 바통을 가진 PC가 이 PC가 아니면 그 PC의 인덱스를 (부를 때마다 PC 하나에 한 번) 읽어, 이미 자기 사본을 올렸는지 본다.
  // 읽지 못하면 올리지 않은 것으로 본다 (그대로 보여 준다).
  /** @type {Map<string, Promise<Record<string, any> | null>>} */
  const holderSessions = new Map();
  const sessionsOf = (m) => {
    if (!holderSessions.has(m)) holderSessions.set(m, isName(m) ? readIndex(cfg, store, root, m).then((x) => x.sessions, () => null) : Promise.resolve(null));
    return holderSessions.get(m);
  };
  return Promise.all(
    top.map(async (s, i) => {
      const b = batons[i];
      const holder = b?.holder ?? machine;
      const moved = holder !== machine && hasOwn(await sessionsOf(holder), s.sessionId);
      // from 은 바통을 가진 PC의 목록에만 붙인다 (다른 PC가 바통을 들고 아직 올리지 않았을 때 A 의 목록에 엉뚱한 '넘어옴' 이 붙지 않게).
      const from = holder === machine && typeof b?.from === "string" && b.from && b.from !== machine ? b.from : null;
      return { ...s, holder, ...(moved ? { movedTo: holder } : {}), ...(from ? { from } : {}) };
    }),
  );
}

// 목록을 보이는 세션과 다른 PC로 넘어간 세션(movedTo)으로 나눈다. holders: 넘어간 PC들 (겹치지 않게)
/** @param {import("../types.mjs").SessionListItem[]} list */
export function splitMoved(list) {
  const shown = list.filter((s) => !s.movedTo);
  const moved = list.filter((s) => s.movedTo);
  return { shown, moved, holders: [...new Set(moved.map((s) => /** @type {string} */ (s.movedTo)))] };
}

// ---------- 제목 바꾸기 ----------

// 이 PC가 올린 세션의 제목을 바꾼다 (대시보드). 인덱스만 고쳐 커밋 하나로 보내고, 대화 기록은 올리지 않는다.
// 다른 PC의 인덱스는 그 PC의 백업만 쓴다 (두 PC가 같은 인덱스를 고치면 서로 덮어쓴다). 그래서 이 PC의 세션만 받는다.
//   title: 새 제목. 비어 있으면(null, "") 붙인 제목을 지우고 자동 제목(/rename, Claude Code 제목, 첫 요청)으로 돌아간다.
//   transcriptPath: 이 PC의 대화 기록 파일. 제목을 지울 때 자동 제목을 다시 정하는 데 쓴다 (없으면 다음 백업 때 정한다).
// 반환: { sessionId, machine, title, titleSource, changed }
export async function renameSession(cfg, { sessionId, title, transcriptPath }) {
  checkName(sessionId, "session");
  if (title != null && typeof title !== "string") throw coded("TITLE_INVALID", "err.titleInvalid");
  if (typeof title === "string" && title.replace(/\s+/g, " ").trim().length > TITLE_MAX) throw coded("TITLE_TOO_LONG", "err.titleTooLong", { max: TITLE_MAX });
  const explicit = cleanTitle(title);
  const store = openStore(cfg);
  const { root, keyId } = await keyContext(cfg, store);
  // 다른 PC가 이 PC의 이름을 바꿨으면 새 이름의 인덱스를 고친다
  await followRenameIn(cfg, store, root);
  // 그 사이 다른 PC가 이 PC의 세션을 지워 인덱스가 바뀌면 처음부터 다시 (지운 세션을 예전 인덱스로 되살리지 않게)
  return retryChanged(() => withLock(INDEX_LOCK, async () => {
    const { index, name: indexName, raw: indexRaw } = await readIndexFile(cfg, store, root, cfg.machine);
    const old = hasOwn(index.sessions, sessionId) ? index.sessions[sessionId] : null;
    if (!old) throw coded("RENAME_NOT_UPLOADED", "err.renameNotUploaded", { machine: cfg.machine, sessionId });
    let next;
    if (explicit) next = { title: explicit, titleSource: "tensei" };
    else {
      let text = null;
      try {
        if (transcriptPath) text = fs.readFileSync(transcriptPath, "utf8");
      } catch {
        /* 대화 기록이 없으면 다음 백업 때 정한다 */
      }
      next = text ? resolveTitle(null, { title: NO_TITLE, titleSource: "none" }, text, sessionId) : { title: NO_TITLE, titleSource: "none" };
    }
    if (old.title === next.title && old.titleSource === next.titleSource) return { sessionId, machine: cfg.machine, ...next, changed: false };
    index.sessions[sessionId] = { ...old, ...next };
    const sealed = sealFile(cfg, Buffer.from(JSON.stringify(index)));
    const guard = fileGuard(store, [{ name: indexName, allowed: [indexRaw, sealed] }]);
    const batch = store.batch({
      message: COMMIT_MESSAGE,
      beforeCommit: async () => {
        await assertSameKey(store, root, keyId);
        await guard();
      },
    });
    await batch.put(indexName, sealed, "index");
    await batch.commit();
    return { sessionId, machine: cfg.machine, ...next, changed: true };
  }));
}

// ---------- 이어받기 ----------

// 경로 문자열이 JSON 안에 들어갈 때의 표기(백슬래시 이스케이프, 슬래시)를 모두 바꾼다.
function rewritePaths(text, from, to) {
  if (!from || !to || from === to) return text;
  const variants = (p) => {
    const fwd = p.replace(/\\/g, "/");
    const back = p.replace(/\//g, "\\");
    return [...new Set([JSON.stringify(back).slice(1, -1), JSON.stringify(fwd).slice(1, -1)])];
  };
  const toJson = JSON.stringify(to).slice(1, -1);
  let out = text;
  for (const v of variants(from).sort((a, b) => b.length - a.length)) out = out.split(v).join(toJson);
  return out;
}

export async function restore(cfg, { machine, sessionId, targetCwd }) {
  checkName(machine, "machine");
  checkName(sessionId, "session");
  const { store, root, keyId } = await open(cfg);
  // 다른 PC가 이 PC의 이름을 바꿨으면 먼저 받아 쓴다 (이어받은 세션을 새 이름 아래로 올린다)
  await followRenameIn(cfg, store, root);
  // 저장소에서 지운 PC는 다시 연결하기 전에는 쓰지 않는다 (이 PC의 대화 기록 파일도 건드리지 않는다).
  const { t: tomb } = await readTomb(cfg, store, root);
  if (machineGone(tomb, cfg.machine)) throw new MachineDeletedError(cfg.machine);
  const index = await readIndex(cfg, store, root, machine);
  const meta = hasOwn(index.sessions, sessionId) ? index.sessions[sessionId] : null;
  if (!meta) throw coded("SESSION_NOT_FOUND", "err.sessionNotFound", { machine, sessionId });
  const raw = await downloadTranscript(cfg, store, root, machine, sessionId, meta);
  const cwd = path.resolve(targetCwd || meta.cwd || process.cwd());
  const text = rewritePaths(raw.toString("utf8"), meta.cwd, cwd);
  const buf = Buffer.from(text, "utf8");
  const dest = path.join(cfg.claudeHome, "projects", encodeProjectDir(cwd), `${sessionId}.jsonl`);

  const backupPath = writeTranscript(dest, buf);
  const baton = await takeAndUpload({ cfg, store, root, keyId, tomb, machine, sessionId, meta, raw, buf, cwd, dest });

  // 자동 백업은 턴마다가 아니라 정한 간격마다 하므로, 원래 PC의 마지막 몇 턴은 아직 올라오지 않았을 수 있다.
  // 얼마나 된 백업인지와, 최신 내용을 받는 방법을 함께 알린다.
  const lastBackupAt = meta.updatedAt ?? null;
  const lastBackupAge = timeAgo(lastBackupAt);
  const note =
    machine === cfg.machine
      ? null
      : tx("note.lastBackup", { age: lastBackupAge, machine });

  return {
    sessionId,
    title: meta.title,
    from: machine,
    cwd,
    cwdExists: fs.existsSync(cwd),
    transcript: dest,
    backupPath,
    baton,
    lastBackupAt,
    lastBackupAge,
    // noteCode: 대시보드는 이 코드를 보고 from·lastBackupAt 으로 고른 언어의 안내를 만든다
    ...(note ? { note, noteCode: "LAST_BACKUP_MAY_LAG" } : {}),
    ...resumeCommand(cwd, sessionId),
  };
}

// 세션의 조각을 모두 받아 원문을 잇는다 (조각이 없거나 모자라면 오류).
async function downloadTranscript(cfg, store, root, machine, sessionId, meta) {
  const packs = new Map();
  const parts = await mapPool([...Array(meta.parts).keys()], 6, async (i) => {
    const p = await readChunk(cfg, store, root, machine, { ...meta, sessionId }, i, packs);
    if (!p) throw coded("CHUNK_MISSING", "err.chunkMissing", { index: i });
    return p;
  });
  let raw = Buffer.concat(parts);
  if (brotliFormat(meta.chunkFormat)) {
    // 새 형식은 인덱스의 bytes 가 올린 원문 크기 그대로다. 인덱스를 쓴 뒤 조각만 더 자랐으면 (폴더·GitLab 에서 다음 백업이
    // 조각을 먼저 쓰고 끊긴 경우) 인덱스 시점까지만 쓴다. 대화 기록은 끝에 붙기만 하므로 그 앞부분은 같다.
    if (raw.length < meta.bytes) throw coded("CHUNK_INCOMPLETE", "err.chunkIncomplete", { machine, sessionId });
    raw = raw.subarray(0, meta.bytes);
  }
  return raw;
}

// 대화 기록 파일을 쓴다. 이 PC에 이미 같은 세션이 있으면 덮어쓰기 전에 보관한다. 반환: 보관한 파일 경로 (없으면 null)
function writeTranscript(dest, buf) {
  let backupPath = null;
  if (fs.existsSync(dest)) {
    backupPath = `${dest}.before-tensei-${Date.now()}`;
    fs.copyFileSync(dest, backupPath);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);
  return backupPath;
}

// 바통을 이 PC로 가져오고(이제부터 이 PC가 이 세션을 올린다), 이 PC 이름 아래로 바로 올려 둔다. 둘 다 커밋 하나로.
// 로컬 상태도 맞춰 다음 백업에는 바뀐 조각만 올라가게 한다. 반환: 새 바통
async function takeAndUpload({ cfg, store, root, keyId, tomb, machine, sessionId, meta, raw, buf, cwd, dest }) {
  const prevHolder = (await readBaton(cfg, store, root, sessionId))?.holder ?? machine;
  const { baton, ops } = batonOps(cfg, root, sessionId, { from: prevHolder });
  const sk = stateKey(cfg, store, sessionId);
  const st = fs.statSync(dest);
  const known = loadState()[sk];
  // 이어받기는 일부러 하는 것이라, 이 PC 이름 아래에서 지웠던 세션이면 삭제 기록을 지우고 되살린다 (revive). 저장소에 조각이 없으니 처음부터.
  const wasGone = sessionGone(tomb, cfg.machine, sessionId) || !!known?.deleted;
  const prev = cfg.machine === machine && !wasGone && sameRoot(known, root) ? known : null;
  if (wasGone) {
    updateProgress(sk, (p) => {
      p.landed = {};
    });
  }
  // 올리는 사이 다른 PC가 이 PC를 지웠으면 (MACHINE_DELETED) 그 사이 저장소에 닿은 조각·바통을 치우고 그대로 알린다.
  // 이 PC에 받아 둔 대화 기록 파일은 그대로 둔다 (이어서 쓸 수 있다. 저장소에만 올리지 않는다).
  const [{ hashes, packed }] = await retryChanged(() =>
    pushSessionsFresh(cfg, store, root, keyId, [
      {
        machine: cfg.machine,
        sessionId,
        buf,
        prev,
        sk,
        extra: ops,
        revive: true,
        // 제목은 경로를 바꾸기 전의 원문으로 정한다 (예전 인덱스의 제목이 첫 요청인지 견줄 때 경로가 달라 보이지 않게).
        makeMeta: () => ({ ...meta, ...resolveTitle(null, meta, raw.toString("utf8"), sessionId), cwd, updatedAt: new Date().toISOString(), restoredFrom: machine }),
      },
    ]),
  ).catch(async (e) => {
    if (e.code === "MACHINE_DELETED") await machineDeletedHere(cfg, store, root, [sessionId]);
    // 올리는 사이 이 PC의 이름이 바뀌었다: 새 이름을 받아 쓰고 알린다 (받은 대화 기록 파일은 그대로. 다시 이어받으면 새 이름으로 올라간다).
    if (e.code === "MACHINE_RENAMED") await followRenameIn(cfg, store, root).catch(() => null);
    throw e;
  });
  updateState((s) => {
    s[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes, packed, root, fmt: FORMAT };
  });
  if (wasGone) fs.rmSync(progressFile(sk).replace(/\.json$/, ".gone"), { force: true });
  return baton;
}

// 복사해 붙여 넣을 명령. 작업 폴더는 다른 PC가 올린 인덱스에서 오므로 그대로 믿지 않는다.
// 큰따옴표 안에서도 셸이 해석하는 문자(" ` $ % ! 와 제어 문자)가 있으면 cd 를 빼고, 그 폴더로 직접 가라고 알린다.
// (& | ; ( ) ^ 등은 cmd·PowerShell·bash 모두 큰따옴표 안에서 글자 그대로라 괜찮다. "R&D" 같은 폴더도 흔하다.)
const UNSAFE_CWD = /["`$%!\u0000-\u001f\u007f]/;

export function resumeCommand(cwd, sessionId) {
  checkName(sessionId, "session");
  if (UNSAFE_CWD.test(cwd)) {
    return {
      command: `claude --resume ${sessionId}`,
      cwdUnsafe: true,
      cwdNoteCode: "CWD_UNSAFE",
      cwdNote: tx("note.cwdUnsafe"),
    };
  }
  return { command: `cd "${cwd}" && claude --resume ${sessionId}` };
}

// "방금", "12분 전", "3시간 전", "2일 전"
export function timeAgo(iso, now = Date.now()) {
  const at = Date.parse(iso ?? "");
  if (!Number.isFinite(at)) return tx("age.unknown");
  const min = Math.floor(Math.max(0, now - at) / 60000);
  if (min < 1) return tx("age.now");
  if (min < 60) return tx("age.minutes", { n: min });
  if (min < 48 * 60) return tx("age.hours", { n: Math.floor(min / 60) });
  return tx("age.days", { n: Math.floor(min / 1440) });
}

// 바통만 가져오기 (이 PC에 이미 최신 기록이 있을 때). 대화 기록은 옮기지 않는다.
// 바통도 없고 저장소의 어느 PC 인덱스에도 없는 세션(지웠거나 처음부터 없던 세션)은 바통을 만들지 않는다
// (지운 세션의 바통이 다시 생기거나, 이 PC의 '지움' 표시가 풀리지 않게). 바통이 있으면(0.1 PC가 쥔 것 포함) 그대로 가져온다.
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {string} sessionId
 */
export async function takeBaton(cfg, sessionId) {
  checkName(sessionId, "session");
  const { store, root } = await open(cfg);
  // 다른 PC가 이 PC의 이름을 바꿨으면 새 이름으로 가져간다
  await followRenameIn(cfg, store, root);
  if (machineGone((await readTomb(cfg, store, root)).t, cfg.machine)) throw new MachineDeletedError(cfg.machine);
  const prev = await readBaton(cfg, store, root, sessionId);
  if (!prev && !(await sessionInStore(cfg, store, root, sessionId))) throw coded("SESSION_NOWHERE", "err.sessionNowhere", { sessionId });
  // 다음 턴에 이 PC의 기록 전체를 다시 올리도록 로컬 상태를 지운다.
  updateState((s) => {
    delete s[stateKey(cfg, store, sessionId)];
  });
  return setBaton(cfg, store, root, sessionId, { from: prev?.holder ?? null });
}

// 저장소의 어느 PC 인덱스에 이 세션이 있는지. 이 PC부터 본다 (흔히 이 PC가 이미 받은 세션이다).
async function sessionInStore(cfg, store, root, sessionId) {
  const names = (await store.list(at(root, "machines"))).filter(isName);
  for (const m of [cfg.machine, ...names.filter((n) => n !== cfg.machine)]) {
    if (!names.includes(m)) continue;
    if (hasOwn((await readIndex(cfg, store, root, m)).sessions, sessionId)) return true;
  }
  return false;
}

// `tensei delete session <질의>` 가 고를 세션들. 세션 ID 가 꼭 맞으면 그것만, 아니면 세션 ID 앞부분이나 제목 앞부분(대소문자 무시)이 맞는 것.
// machine 을 주면 그 PC에서만 찾는다. 반환: [{ machine, sessionId, title, messages, updatedAt }]
/**
 * @param {import("../types.mjs").Config} cfg
 * @param {string} query
 * @param {{ machine?: string | null }} [opts]
 */
export async function findSessions(cfg, query, { machine } = {}) {
  const q = typeof query === "string" ? query.trim() : "";
  if (!q) throw msgError("err.deleteQueryRequired");
  if (machine !== undefined) checkName(machine, "machine");
  const { store, root } = await open(cfg);
  const names = (await store.list(at(root, "machines"))).filter(isName);
  if (machine !== undefined && !names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names });
  const all = [];
  await mapPool(machine !== undefined ? [machine] : names, 4, async (m) => {
    let index;
    try {
      index = await readIndex(cfg, store, root, m);
    } catch {
      return; // 읽지 못하는 PC 는 건너뛴다
    }
    for (const [id, s] of Object.entries(index.sessions)) {
      if (isName(id)) all.push({ machine: m, sessionId: id, title: s?.title ?? NO_TITLE, titleSource: s?.titleSource ?? null, messages: s?.messages ?? null, updatedAt: s?.updatedAt ?? null });
    }
  });
  const exact = all.filter((s) => s.sessionId === q);
  if (exact.length) return exact;
  const lq = q.toLowerCase();
  return all.filter((s) => s.sessionId.startsWith(q) || String(s.title).toLowerCase().startsWith(lq));
}
