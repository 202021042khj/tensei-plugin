// Tensei sync 핵심 로직. Node 기본 모듈만 쓴다.
//
// 저장소 안의 구조 (GitHub / GitLab 저장소, 또는 폴더):
//   machines/<machine>/index.json(.enc)                 ← 그 PC의 세션 목록 (목록 보기는 이 파일 하나만 읽는다)
//   machines/<machine>/sessions/<id>/0000.part(.enc)    ← 대화 기록을 256KB 조각으로 나눈 것
//   batons/<id>.json                                    ← 지금 이 세션을 이어가는 PC
//
// 대화 기록은 끝에 줄이 붙기만 하므로, 턴마다 바뀐 마지막 조각만 다시 올린다.
// Git 저장소가 턴마다 대화 전체를 이력으로 쌓아 불어나는 것을 막기 위해서다.
//
// 원칙: 대화 기록만 옮긴다. 로그인 정보·설정 파일은 절대 건드리지 않는다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { openStore } from "./stores.mjs";

export const CHUNK = 256 * 1024;
const HOME = process.env.TENSEI_HOME || path.join(os.homedir(), ".tensei");
export const CONFIG_PATH = path.join(HOME, "config.json");
const KEY_PATH = path.join(HOME, "key");
const STATE_PATH = path.join(HOME, "state.json");

// ---------- 설정 ----------

export function loadConfig() {
  let file = {};
  try {
    file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    /* 아직 init 전 */
  }
  // 예전 형식(store 만 있음) 호환
  if (!file.backend && file.store) file.backend = "folder";
  let key = process.env.TENSEI_KEY || null;
  if (!key) {
    try {
      key = fs.readFileSync(KEY_PATH, "utf8").trim() || null;
    } catch {
      /* 키 없음 */
    }
  }
  const backend = process.env.TENSEI_BACKEND || file.backend || (process.env.TENSEI_STORE ? "folder" : null);
  return {
    machine: process.env.TENSEI_MACHINE || file.machine || os.hostname(),
    backend,
    store: process.env.TENSEI_STORE || file.store || null,
    repo: process.env.TENSEI_REPO || file.repo || null,
    host: file.host || null,
    key,
    claudeHome: process.env.TENSEI_CLAUDE_HOME || path.join(os.homedir(), ".claude"),
  };
}

export function isRemote(cfg) {
  return cfg.backend === "github" || cfg.backend === "gitlab";
}

export function newKey() {
  return crypto.randomBytes(32).toString("base64url");
}

export function saveConfig({ machine, backend, store, repo, host }, key) {
  if (!machine || !/^[\w.-]+$/.test(machine)) throw new Error("machine 이름은 영문·숫자·-_. 만 쓸 수 있습니다.");
  fs.mkdirSync(HOME, { recursive: true });
  const cfg = { machine, backend, ...(store ? { store: path.resolve(store) } : {}), ...(repo ? { repo } : {}), ...(host ? { host } : {}) };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  if (key) fs.writeFileSync(KEY_PATH, key, { mode: 0o600 });
  return cfg;
}

// ---------- 로컬 상태 (변경 없는 턴은 네트워크 없이 건너뛰기 위해) ----------

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveState(s) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(STATE_PATH, JSON.stringify(s));
}

const stateKey = (cfg, store, id) => `${store.kind}:${store.label}:${cfg.machine}:${id}`;

// ---------- 암호화 ----------

const MAGIC = Buffer.from("TNS1");

function encrypt(buf, pass) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

function decrypt(buf, pass) {
  if (!pass) throw new Error("이 저장소는 암호화되어 있습니다. 다른 PC에서 `tensei link` 로 키를 받아 설정하세요.");
  const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48);
  const key = crypto.scryptSync(pass, salt, 32);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(buf.subarray(48)), d.final()]);
  } catch {
    throw new Error("복호화 실패: 이 PC의 키가 저장소를 만든 키와 다릅니다.");
  }
}

// 암호화 여부에 따라 이름 끝에 .enc 를 붙여 쓰고, 읽을 때는 둘 다 찾아본다.
function encName(cfg, k) {
  return cfg.key ? `${k}.enc` : k;
}

async function putFile(cfg, store, k, buf, msg) {
  if (isRemote(cfg) && !cfg.key) throw new Error("GitHub/GitLab 저장소는 암호화 키가 필요합니다. `tensei init` 을 다시 실행하세요.");
  await store.write(encName(cfg, k), cfg.key ? encrypt(buf, cfg.key) : buf, msg);
}

async function getFile(cfg, store, k) {
  const enc = await store.read(`${k}.enc`);
  if (enc) return decrypt(enc, cfg.key);
  return store.read(k);
}

// ---------- 경로 ----------

// Claude Code 는 작업 경로의 영문·숫자 외 문자를 모두 '-' 로 바꿔 프로젝트 폴더 이름을 만든다.
// 예: C:\Users\A\proj → C--Users-A-proj
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const indexKey = (m) => `machines/${m}/index.json`;
const partKey = (m, id, i) => `machines/${m}/sessions/${id}/${String(i).padStart(4, "0")}.part`;
const batonKey = (id) => `batons/${id}.json`;

// ---------- 대화 기록 읽기 ----------

function extractTitle(text) {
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
    if (s && !s.trimStart().startsWith("<")) return s.replace(/\s+/g, " ").trim().slice(0, 80);
  }
  return "(제목 없음)";
}

function countMessages(text) {
  let n = 0;
  for (const line of text.split("\n")) if (line.includes('"type":"user"') || line.includes('"type":"assistant"')) n++;
  return n;
}

function chunksOf(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i += CHUNK) out.push(buf.subarray(i, i + CHUNK));
  if (!out.length) out.push(Buffer.alloc(0));
  return out;
}

const hash = (b) => crypto.createHash("sha256").update(b).digest("hex");

// ---------- 인덱스 ----------

async function readIndex(cfg, store, machine) {
  const b = await getFile(cfg, store, indexKey(machine));
  return b ? JSON.parse(b.toString("utf8")) : { sessions: {} };
}

async function writeIndex(cfg, store, machine, index, msg) {
  await putFile(cfg, store, indexKey(machine), Buffer.from(JSON.stringify(index)), msg);
}

// ---------- 바통 ----------

export async function getBaton(cfg, id, store = openStore(cfg)) {
  const b = await store.read(batonKey(id));
  return b ? JSON.parse(b.toString("utf8")) : null;
}

async function setBaton(cfg, store, id, extra = {}) {
  const b = { sessionId: id, holder: cfg.machine, at: new Date().toISOString(), ...extra };
  await store.write(batonKey(id), Buffer.from(JSON.stringify(b, null, 2)), `tensei: baton ${id} → ${cfg.machine}`);
  return b;
}

// 조각을 올린다. 로컬 상태의 해시와 다른 첫 조각부터 끝까지만 쓴다.
async function uploadChunks(cfg, store, machine, id, buf, prev) {
  const parts = chunksOf(buf);
  const hashes = parts.map(hash);
  let start = 0;
  if (prev?.hashes) while (start < parts.length && prev.hashes[start] === hashes[start]) start++;
  for (let i = start; i < parts.length; i++) await putFile(cfg, store, partKey(machine, id, i), parts[i], `tensei: ${machine} ${id} part ${i}`);
  // 기록이 줄었다면 남는 조각을 지운다 (드문 경우).
  for (let i = parts.length; i < (prev?.hashes?.length ?? 0); i++) await store.remove(encName(cfg, partKey(machine, id, i)));
  return { hashes, written: parts.length - start };
}

// ---------- 백업 (턴마다 훅에서 호출) ----------

// 반환: { status: "uploaded" | "unchanged" | "held-elsewhere" | "no-transcript", ... }
export async function backup(cfg, { sessionId, transcriptPath, cwd }) {
  if (!sessionId || !transcriptPath || !fs.existsSync(transcriptPath)) return { status: "no-transcript" };
  const store = openStore(cfg);
  const st = fs.statSync(transcriptPath);
  const state = loadState();
  const sk = stateKey(cfg, store, sessionId);
  const prev = state[sk];
  if (prev && prev.bytes === st.size && prev.mtimeMs === st.mtimeMs) return { status: "unchanged" };

  const baton = await getBaton(cfg, sessionId, store);
  // 다른 PC가 이 세션을 이어받았다면 올리지 않는다. 올리면 그쪽 최신 기록과 섞인다.
  if (baton && baton.holder !== cfg.machine) return { status: "held-elsewhere", baton };

  const buf = fs.readFileSync(transcriptPath);
  const text = buf.toString("utf8");
  const { hashes, written } = await uploadChunks(cfg, store, cfg.machine, sessionId, buf, prev);

  const index = await readIndex(cfg, store, cfg.machine);
  const old = index.sessions[sessionId];
  const meta = {
    sessionId,
    machine: cfg.machine,
    cwd: cwd ?? old?.cwd ?? null,
    title: old?.title && old.title !== "(제목 없음)" ? old.title : extractTitle(text),
    messages: countMessages(text),
    bytes: st.size,
    parts: hashes.length,
    updatedAt: new Date().toISOString(),
    ...(old?.restoredFrom ? { restoredFrom: old.restoredFrom } : {}),
  };
  index.sessions[sessionId] = meta;
  await writeIndex(cfg, store, cfg.machine, index, `tensei: ${cfg.machine} ${sessionId} (${meta.messages} msgs)`);
  if (!baton) await setBaton(cfg, store, sessionId);

  state[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes };
  saveState(state);
  return { status: "uploaded", meta, written };
}

// ---------- 목록 ----------

export async function listMachines(cfg) {
  const store = openStore(cfg);
  const names = await store.list("machines");
  return Promise.all(
    names.map(async (m) => ({ machine: m, isThisMachine: m === cfg.machine, sessions: Object.keys((await readIndex(cfg, store, m)).sessions).length })),
  );
}

// 저장소 경로와 파일 경로에 들어가는 값은 형식을 확인한다 (경로 탈출 방지).
function checkName(v, what) {
  if (typeof v !== "string" || !/^[\w.-]+$/.test(v) || v === "." || v === "..") throw new Error(`${what} 형식이 올바르지 않습니다: ${v}`);
}

export async function listSessions(cfg, machine, { limit = 20 } = {}) {
  checkName(machine, "컴퓨터 이름");
  const store = openStore(cfg);
  const index = await readIndex(cfg, store, machine);
  const all = Object.values(index.sessions);
  if (!all.length) {
    const names = await store.list("machines");
    if (!names.includes(machine)) throw new Error(`'${machine}' 의 세션이 저장소에 없습니다. 저장소에 있는 컴퓨터: ${names.join(", ") || "(없음)"}`);
  }
  all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const top = all.slice(0, limit);
  const batons = await Promise.all(top.map((s) => getBaton(cfg, s.sessionId, store)));
  return top.map((s, i) => ({ ...s, holder: batons[i]?.holder ?? machine }));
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
  checkName(machine, "컴퓨터 이름");
  checkName(sessionId, "세션 ID");
  const store = openStore(cfg);
  const index = await readIndex(cfg, store, machine);
  const meta = index.sessions[sessionId];
  if (!meta) throw new Error(`'${machine}' 에 세션 ${sessionId} 가 없습니다.`);
  const parts = [];
  for (let i = 0; i < meta.parts; i++) {
    const p = await getFile(cfg, store, partKey(machine, sessionId, i));
    if (!p) throw new Error(`대화 기록 조각 ${i} 가 저장소에 없습니다. 아직 동기화 중일 수 있으니 잠시 뒤 다시 시도하세요.`);
    parts.push(p);
  }
  const cwd = path.resolve(targetCwd || meta.cwd || process.cwd());
  const text = rewritePaths(Buffer.concat(parts).toString("utf8"), meta.cwd, cwd);
  const buf = Buffer.from(text, "utf8");
  const dest = path.join(cfg.claudeHome, "projects", encodeProjectDir(cwd), `${sessionId}.jsonl`);

  // 이 PC에 이미 같은 세션이 있으면 덮어쓰기 전에 보관한다.
  let backupPath = null;
  if (fs.existsSync(dest)) {
    backupPath = `${dest}.before-tensei-${Date.now()}`;
    fs.copyFileSync(dest, backupPath);
  }
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, buf);

  // 바통을 이 PC로 가져온다. 이제부터 이 PC가 이 세션을 올린다.
  const prevHolder = (await getBaton(cfg, sessionId, store))?.holder ?? machine;
  const baton = await setBaton(cfg, store, sessionId, { from: prevHolder });

  // 이 PC 이름 아래로 바로 올려 두고, 로컬 상태도 맞춰 다음 턴에는 바뀐 조각만 올라가게 한다.
  const sk = stateKey(cfg, store, sessionId);
  const state = loadState();
  const own = await readIndex(cfg, store, cfg.machine);
  const { hashes } = await uploadChunks(cfg, store, cfg.machine, sessionId, buf, cfg.machine === machine ? state[sk] : null);
  const st = fs.statSync(dest);
  own.sessions[sessionId] = { ...meta, machine: cfg.machine, cwd, bytes: st.size, parts: hashes.length, updatedAt: new Date().toISOString(), restoredFrom: machine };
  await writeIndex(cfg, store, cfg.machine, own, `tensei: ${cfg.machine} restored ${sessionId} from ${machine}`);
  state[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes };
  saveState(state);

  return {
    sessionId,
    title: meta.title,
    from: machine,
    cwd,
    cwdExists: fs.existsSync(cwd),
    transcript: dest,
    backupPath,
    baton,
    command: `cd "${cwd}" && claude --resume ${sessionId}`,
  };
}

// 바통만 가져오기 (이 PC에 이미 최신 기록이 있을 때). 대화 기록은 옮기지 않는다.
export async function takeBaton(cfg, sessionId) {
  checkName(sessionId, "세션 ID");
  const store = openStore(cfg);
  const prev = await getBaton(cfg, sessionId, store);
  // 다음 턴에 이 PC의 기록 전체를 다시 올리도록 로컬 상태를 지운다.
  const state = loadState();
  delete state[stateKey(cfg, store, sessionId)];
  saveState(state);
  return setBaton(cfg, store, sessionId, { from: prev?.holder ?? null });
}

// ---------- 설정 (CLI 와 대시보드가 함께 쓴다) ----------

// opts: { machine, backend, repo?, host?, store?, key?, encrypt?, join? }
// join: 다른 PC가 이미 쓰는 저장소에 연결. 저장소를 새로 만들지 않고, 키가 꼭 있어야 한다.
export async function setup(opts) {
  const { resolveRepo } = await import("./stores.mjs");
  const prev = loadConfig();
  const machine = (opts.machine || prev.machine || "").trim();
  const backend = opts.backend;
  if (!machine || !/^[\w.-]+$/.test(machine)) throw new Error("machine 이름은 영문·숫자·-_. 만 쓸 수 있습니다.");
  if (!["github", "gitlab", "folder"].includes(backend)) throw new Error("저장소 종류는 github, gitlab, folder 중 하나입니다.");
  if (backend === "folder" && !opts.store) throw new Error("동기화 폴더 경로를 입력하세요.");
  if (opts.join && !opts.key?.trim()) throw new Error(LINK_HELP);
  const host = opts.host?.trim() || undefined;
  const repo = backend === "folder" ? undefined : await resolveRepo({ backend, repo: opts.repo?.trim() || undefined, host });
  const store = backend === "folder" ? path.resolve(opts.store) : undefined;

  // 키: 넘겨받은 키 > 이미 있는 키. 설정을 저장하기 전에 저장소를 먼저 확인한다.
  let key = opts.key?.trim() || prev.key || null;
  const s = openStore({ backend, repo, host, store, key });
  const made = await s.ensure({ create: !opts.join });
  const others = made === "exists" ? (await s.list("machines")).filter((m) => m !== machine) : [];
  if (others.length) await checkKey({ backend, repo, host, store, key }, s, others);

  // 비어 있는 저장소에서만 새 키를 만든다. GitHub/GitLab 은 암호화가 필수다.
  let createdKey = false;
  if (!key && (backend !== "folder" || opts.encrypt)) {
    key = newKey();
    createdKey = true;
  }
  const cfg = saveConfig({ machine, backend, store, repo, host }, key);
  return { machine: cfg.machine, backend, label: s.label, created: made === "created", encrypted: !!key, createdKey, otherMachines: others };
}

const LINK_HELP = "이미 쓰고 있는 저장소에 연결하려면 그 저장소를 처음 설정한 PC의 키가 필요합니다. 그 PC에서 `tensei link` 를 실행하거나 대시보드의 '다른 PC 연결'을 눌러 나온 명령을 이 PC에서 실행하세요.";

// 다른 PC의 백업이 있는 저장소라면, 이 키로 그 기록을 읽을 수 있는지 확인한다.
// 키 없이 넘어가면 새 키가 만들어져 서로의 기록을 읽지 못하게 된다.
async function checkKey(cfg, store, others) {
  const who = others.join(", ");
  if (isRemote(cfg) && !cfg.key) throw new Error(`이 저장소에는 이미 ${who} 의 백업이 있습니다. ${LINK_HELP}`);
  try {
    await readIndex(cfg, store, others[0]);
  } catch {
    if (!cfg.key) throw new Error(`이 저장소에는 이미 ${who} 의 암호화된 백업이 있습니다. ${LINK_HELP}`);
    throw new Error(`키가 이 저장소와 맞지 않습니다 (${others[0]} 의 기록을 읽지 못함). 연결 명령의 --key 값을 그대로 옮겼는지 확인하세요.`);
  }
}

// 다른 PC에서 실행할 연결 명령. 암호화 키가 들어 있다.
export function linkCommand(cfg = loadConfig()) {
  if (!cfg.backend) throw new Error("먼저 저장소를 설정하세요.");
  const parts = ["tensei init --machine <다른-PC-이름>", `--backend ${cfg.backend}`];
  if (cfg.repo) parts.push(`--repo ${cfg.repo}`);
  if (cfg.host) parts.push(`--host ${cfg.host}`);
  if (cfg.store) parts.push(`--store "<그 PC에서 같은 폴더의 경로>"`);
  if (cfg.key) parts.push(`--key ${cfg.key}`);
  return parts.join(" ");
}

export { openStore };
