// Tensei sync 핵심 로직. Node 기본 모듈만 쓴다.
//
// 저장소 안의 구조 (GitHub / GitLab 저장소, 또는 폴더):
//   tensei-key.json                                           ← 키 표식: 지금 키의 ID, 파일이 있는 위치(root), 키 확인용 암호문
//   <root>/machines/<machine>/index.json(.enc)                ← 그 PC의 세션 목록 (목록 보기는 이 파일 하나만 읽는다)
//   <root>/machines/<machine>/sessions/<id>/0000.part(.enc)   ← 대화 기록을 256KB 조각으로 나눈 것
//   <root>/batons/<id>.json(.enc)                             ← 지금 이 세션을 이어가는 PC
//                                                                (root "" 에서는 0.1 PC용 평문 자리표시 batons/<id>.json 도 둔다. 아래 '바통' 참고)
//
// root 는 처음엔 "" (저장소 맨 위, 0.1 과 같은 위치)이고, 키를 바꾸면(tensei rekey) "k/<키 ID>" 로 옮긴다.
// 새 위치에 새 키로 모두 써 둔 뒤 표식 한 파일만 바꿔서, 도중에 끊겨도 예전 키와 예전 파일이 그대로 남는다.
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
// 키 교체 중인 새 키. 표식을 바꾼 뒤 이 PC의 키로 옮기기 전에 끊기면 다음 실행 때 마저 옮긴다.
const KEY_PENDING_PATH = path.join(HOME, "key.pending");
// 키 교체 전의 키. 교체 도중 예전 위치에 늦게 올라온 기록을 꺼내야 할 때만 쓴다.
const KEY_PREV_PATH = path.join(HOME, "key.prev");
const STATE_PATH = path.join(HOME, "state.json");

// 저장소에 남는 커밋 메시지. 컴퓨터 이름·세션 ID·메시지 수 같은 정보를 넣지 않는다.
export const COMMIT_MESSAGE = "tensei: sync";
const MARKER = "tensei-key.json";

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

function writeSecret(file, value) {
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

export function saveConfig({ machine, backend, store, repo, host }, key) {
  if (!machine || !/^[\w.-]+$/.test(machine)) throw new Error("machine 이름은 영문·숫자·-_. 만 쓸 수 있습니다.");
  fs.mkdirSync(HOME, { recursive: true });
  const cfg = { machine, backend, ...(store ? { store: path.resolve(store) } : {}), ...(repo ? { repo } : {}), ...(host ? { host } : {}) };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  if (key) writeSecret(KEY_PATH, key);
  // 암호화 없이 쓰는 저장소로 바꿨다면, 남아 있던 키가 다시 쓰이지 않게 옆으로 치운다 (지우지 않는다).
  else if (fs.existsSync(KEY_PATH)) fs.renameSync(KEY_PATH, `${KEY_PATH}.unused-${Date.now()}`);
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
// 캐시된 조각 해시는 같은 위치(root)에 올린 것일 때만 믿는다. 키를 바꿔 위치가 옮겨졌으면 처음부터 다시 올린다.
const sameRoot = (prev, root) => !!prev && (prev.root ?? "") === root;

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
  if (!pass) throw new Error("이 저장소는 암호화되어 있습니다. 처음 설정한 PC에서 `tensei link` 로 연결 코드를 받아 `tensei join` 으로 연결하세요.");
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

async function putFile(cfg, store, k, buf) {
  if (isRemote(cfg) && !cfg.key) throw new Error("GitHub/GitLab 저장소는 암호화 키가 필요합니다. `tensei init` 을 다시 실행하세요.");
  await store.write(encName(cfg, k), cfg.key ? encrypt(buf, cfg.key) : buf, COMMIT_MESSAGE);
}

// 실제로 읽은 파일 이름(name)도 돌려준다. 키를 바꾼 뒤 예전 파일을 지울 때 쓴다.
async function getFileNamed(cfg, store, k) {
  const enc = await store.read(`${k}.enc`);
  if (enc) return { buf: decrypt(enc, cfg.key), name: `${k}.enc` };
  const plain = await store.read(k);
  return plain ? { buf: plain, name: k } : null;
}

async function getFile(cfg, store, k) {
  return (await getFileNamed(cfg, store, k))?.buf ?? null;
}

// ---------- 경로 ----------

// Claude Code 는 작업 경로의 영문·숫자 외 문자를 모두 '-' 로 바꿔 프로젝트 폴더 이름을 만든다.
// 예: C:\Users\A\proj → C--Users-A-proj
export function encodeProjectDir(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

const at = (root, k) => (root ? `${root}/${k}` : k);
const indexRel = (m) => `machines/${m}/index.json`;
const partRel = (m, id, i) => `machines/${m}/sessions/${id}/${String(i).padStart(4, "0")}.part`;
const batonRel = (id) => `batons/${id}.json`;
const indexKey = (root, m) => at(root, indexRel(m));
const partKey = (root, m, id, i) => at(root, partRel(m, id, i));
const batonKey = (root, id) => at(root, batonRel(id));

// ---------- 키 표식 ----------
//
// tensei-key.json (평문): { v: 1, keyId, root, proof }
//   keyId: 키마다 새로 뽑는 임의 값 (키에서 만든 값이 아니다)
//   proof: "tensei-key:<keyId>" 를 그 키로 암호화한 것. 이걸 풀 수 있으면 지금 키를 가진 것이다.
// 다른 PC가 키를 바꾸면 이 PC의 키로는 proof 가 풀리지 않으므로, 예전 키로 올리지 않고 멈춘다.

const KEY_CHANGED_HELP =
  "저장소의 암호화 키가 바뀌었습니다 (다른 PC에서 `tensei rekey`). 이 PC의 키는 예전 것이라 아무것도 올리지 않습니다. 키를 바꾼 PC에서 `tensei link` 로 새 연결 코드를 받아, 이 PC에서 `tensei join --machine <이 PC 이름>` 으로 다시 연결하세요.";
const NO_KEY_HELP =
  "이 저장소는 암호화되어 있는데 이 PC에는 키가 없습니다. 처음 설정한 PC에서 `tensei link` 로 연결 코드를 받아, 이 PC에서 `tensei join --machine <이 PC 이름>` 으로 연결하세요.";

export class KeyChangedError extends Error {
  constructor(message = KEY_CHANGED_HELP) {
    super(message);
    this.code = "KEY_CHANGED";
  }
}

async function readMarker(store) {
  const b = await store.read(MARKER);
  if (!b) return null;
  let m;
  try {
    m = JSON.parse(b.toString("utf8"));
  } catch {
    /* 아래에서 오류 */
  }
  // root 는 저장소 경로에 그대로 붙으므로 형식을 엄격히 확인한다 (경로 탈출 방지).
  if (m?.v !== 1 || !/^[0-9a-f]{16}$/.test(m.keyId ?? "") || !/^(k\/[0-9a-f]{16})?$/.test(m.root ?? "") || typeof m.proof !== "string") {
    throw new Error(`저장소의 키 표식(${MARKER})을 읽지 못했습니다.`);
  }
  return m;
}

function proofOk(marker, key) {
  if (!key) return false;
  try {
    return decrypt(Buffer.from(marker.proof, "base64"), key).toString("utf8") === `tensei-key:${marker.keyId}`;
  } catch {
    return false;
  }
}

async function writeMarker(store, key, keyId, root) {
  const proof = encrypt(Buffer.from(`tensei-key:${keyId}`), key).toString("base64");
  await store.write(MARKER, Buffer.from(JSON.stringify({ v: 1, keyId, root, proof }, null, 2)), COMMIT_MESSAGE);
}

const newKeyId = () => crypto.randomBytes(8).toString("hex");
// 로컬 캐시에만 쓰는 키 지문. 저장소에는 올리지 않는다.
const localFingerprint = (key) => crypto.createHash("sha256").update(`tensei-local:${key}`).digest("hex").slice(0, 16);
const keyOkKey = (store) => `keyok:${store.kind}:${store.label}`;

function readSecret(file) {
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

// key.pending 을 이 PC의 키로 옮긴다. 예전 키는 key.prev 로 남긴다.
function promotePendingKey(newK) {
  if (fs.existsSync(KEY_PATH)) fs.copyFileSync(KEY_PATH, KEY_PREV_PATH);
  writeSecret(KEY_PATH, newK);
  fs.rmSync(KEY_PENDING_PATH, { force: true });
}

// 저장소를 쓰기 전에 부른다. 이 PC의 키가 지금 키인지 확인하고, 파일이 있는 위치(root)를 돌려준다.
// 확인 결과는 로컬에 캐시해서, 같은 키·같은 표식이면 매번 복호화하지 않는다.
async function keyContext(cfg, store) {
  const marker = await readMarker(store);
  if (!marker) return { root: "", keyId: null }; // 0.1 에서 만든 저장소, 또는 암호화 없는 폴더
  if (!cfg.key) throw new KeyChangedError(NO_KEY_HELP);
  const state = loadState();
  if (state[keyOkKey(store)] !== `${marker.keyId}:${localFingerprint(cfg.key)}`) {
    if (!proofOk(marker, cfg.key)) {
      // 이 PC에서 키를 바꾸다 표식만 바꾸고 끊긴 경우: 새 키가 key.pending 에 있으면 마저 옮긴다.
      const pending = readSecret(KEY_PENDING_PATH);
      if (!pending || process.env.TENSEI_KEY || !proofOk(marker, pending)) throw new KeyChangedError();
      promotePendingKey(pending);
      cfg.key = pending;
    }
    state[keyOkKey(store)] = `${marker.keyId}:${localFingerprint(cfg.key)}`;
    saveState(state);
  }
  return { root: marker.root, keyId: marker.keyId };
}

// 저장소를 열고 키를 확인한다. 대부분의 작업이 이걸로 시작한다.
async function open(cfg) {
  const store = openStore(cfg);
  const { root, keyId } = await keyContext(cfg, store);
  return { store, root, keyId };
}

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

async function readIndex(cfg, store, root, machine) {
  const b = await getFile(cfg, store, indexKey(root, machine));
  return b ? JSON.parse(b.toString("utf8")) : { sessions: {} };
}

async function writeIndex(cfg, store, root, machine, index) {
  await putFile(cfg, store, indexKey(root, machine), Buffer.from(JSON.stringify(index)));
}

// ---------- 바통 ----------
// 암호화하는 저장소에서는 바통도 암호화한다 (batons/<id>.json.enc).
//
// 0.1 PC와 섞여 쓰는 동안(root "")의 호환:
//   0.1 은 평문 batons/<id>.json 만 읽는다. 암호화한 바통만 두면 0.1 PC는 바통이 없다고 보고 남의 세션을 계속 올린다.
//   그래서 0.2 는 평문 자리에 컴퓨터 이름 없이 "0.2 PC가 가졌다"는 자리표시(stub)를 함께 둔다.
//   0.1 PC는 그걸 남의 바통으로 보고 경고하며 올리지 않는다.
//   0.1 PC가 `tensei take` 등으로 평문 자리에 진짜 바통을 쓰면, 암호화한 바통보다 새것일 때 그쪽을 따른다.
// 키를 바꾼 뒤(root "k/...")에는 0.1 PC가 끼어들 수 없으므로 암호화한 바통만 본다.

const STUB_HOLDER = "tensei 0.2 PC (이 PC의 tensei 도 업데이트하세요)";
const isStub = (b) => b?.stub === true;

function parseBaton(buf) {
  try {
    const b = JSON.parse(buf.toString("utf8"));
    return b && typeof b === "object" && typeof b.holder === "string" ? b : null;
  } catch {
    return null; // 동기화 충돌 등으로 깨진 파일은 없는 것으로 본다
  }
}

async function readBaton(cfg, store, root, id) {
  return (await readBatonNamed(cfg, store, root, id))?.baton ?? null;
}

// 반환: { baton, plain } 또는 null
//   plain: 0.1 이 쓴 진짜 평문 바통(자리표시가 아닌 것)이 암호화하는 저장소에 남아 있다. 이 PC가 가진 바통이면 다시 써서 암호화한다.
async function readBatonNamed(cfg, store, root, id) {
  const k = batonKey(root, id);
  if (!cfg.key) {
    const b = await store.read(k);
    const baton = b && parseBaton(b);
    return baton && !isStub(baton) ? { baton, plain: false } : null;
  }
  const [encBuf, plainBuf] = await Promise.all([store.read(`${k}.enc`), root ? null : store.read(k)]);
  const enc = encBuf ? parseBaton(decrypt(encBuf, cfg.key)) : null;
  const plainB = plainBuf ? parseBaton(plainBuf) : null;
  const legacy = plainB && !isStub(plainB) ? plainB : null;
  // 둘 다 있으면 더 나중에 쓴 쪽을 따른다 (0.1 PC가 자리표시를 덮어쓰고 바통을 가져간 경우).
  if (legacy && (!enc || String(legacy.at ?? "") > String(enc.at ?? ""))) return { baton: legacy, plain: true };
  return enc ? { baton: enc, plain: !!legacy } : null;
}

export async function getBaton(cfg, id) {
  const { store, root } = await open(cfg);
  return readBaton(cfg, store, root, id);
}

async function setBaton(cfg, store, root, id, extra = {}) {
  const b = { sessionId: id, holder: cfg.machine, at: new Date().toISOString(), ...extra };
  const json = (o) => Buffer.from(JSON.stringify(o, null, 2));
  if (cfg.key && !root) {
    // 암호화한 바통과 0.1 PC용 평문 자리표시를 커밋 하나로 쓴다. 자리표시에는 컴퓨터 이름이 없다.
    await store.writeBatch(
      [
        { path: `${batonKey(root, id)}.enc`, buf: encrypt(json(b), cfg.key) },
        { path: batonKey(root, id), buf: json({ sessionId: id, holder: STUB_HOLDER, at: b.at, stub: true }) },
      ],
      COMMIT_MESSAGE,
    );
  } else {
    await putFile(cfg, store, batonKey(root, id), json(b));
  }
  return b;
}

// 조각을 올린다. 로컬 상태의 해시와 다른 첫 조각부터 끝까지만 쓴다.
async function uploadChunks(cfg, store, root, machine, id, buf, prev) {
  const parts = chunksOf(buf);
  const hashes = parts.map(hash);
  let start = 0;
  if (prev?.hashes) while (start < parts.length && prev.hashes[start] === hashes[start]) start++;
  for (let i = start; i < parts.length; i++) await putFile(cfg, store, partKey(root, machine, id, i), parts[i]);
  // 기록이 줄었다면 남는 조각을 지운다 (드문 경우).
  for (let i = parts.length; i < (prev?.hashes?.length ?? 0); i++) await store.remove(encName(cfg, partKey(root, machine, id, i)), COMMIT_MESSAGE);
  return { hashes, written: parts.length - start };
}

// ---------- 백업 (턴마다 훅에서 호출) ----------

// 반환: { status: "uploaded" | "unchanged" | "held-elsewhere" | "key-changed" | "no-transcript", ... }
// uploaded 일 때 label 은 저장소 이름(github.com/owner/repo 등)이다. 키·토큰은 들어 있지 않다.
// key-changed: 다른 PC가 키를 바꿨다. 예전 키로 쓰면 아무도 못 읽는 파일이 생기므로 아무것도 올리지 않는다.
export async function backup(cfg, { sessionId, transcriptPath, cwd }) {
  if (!sessionId || !transcriptPath || !fs.existsSync(transcriptPath)) return { status: "no-transcript" };
  const store = openStore(cfg);
  const st = fs.statSync(transcriptPath);
  const state = loadState();
  const sk = stateKey(cfg, store, sessionId);
  let prev = state[sk];
  if (prev && prev.bytes === st.size && prev.mtimeMs === st.mtimeMs) return { status: "unchanged" };

  let root;
  try {
    ({ root } = await keyContext(cfg, store));
  } catch (e) {
    if (e.code === "KEY_CHANGED") return { status: "key-changed", message: e.message };
    throw e;
  }
  if (!sameRoot(prev, root)) prev = null;

  const found = await readBatonNamed(cfg, store, root, sessionId);
  const baton = found?.baton ?? null;
  // 다른 PC가 이 세션을 이어받았다면 올리지 않는다. 올리면 그쪽 최신 기록과 섞인다.
  if (baton && baton.holder !== cfg.machine) return { status: "held-elsewhere", baton };
  // 이 PC가 가진 바통이 0.1 평문으로 남아 있으면 이번에 암호화해 다시 쓴다 (평문 자리에는 이름 없는 자리표시만 남는다).
  if (baton && found.plain && cfg.key) await setBaton(cfg, store, root, sessionId, baton.from !== undefined ? { from: baton.from } : {});

  const buf = fs.readFileSync(transcriptPath);
  const text = buf.toString("utf8");
  const { hashes, written } = await uploadChunks(cfg, store, root, cfg.machine, sessionId, buf, prev);

  const index = await readIndex(cfg, store, root, cfg.machine);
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
  await writeIndex(cfg, store, root, cfg.machine, index);
  if (!baton) await setBaton(cfg, store, root, sessionId);

  state[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes, root };
  saveState(state);
  return { status: "uploaded", meta, written, label: store.label };
}

// ---------- 목록 ----------

export async function listMachines(cfg) {
  const { store, root } = await open(cfg);
  const names = await store.list(at(root, "machines"));
  // 한 PC의 기록을 못 읽어도(다른 키로 올린 경우 등) 나머지는 보여 주고, 그 PC에만 이유를 붙인다.
  return Promise.all(
    names.map(async (m) => {
      const base = { machine: m, isThisMachine: m === cfg.machine };
      try {
        return { ...base, sessions: Object.keys((await readIndex(cfg, store, root, m)).sessions).length };
      } catch (e) {
        return { ...base, sessions: null, error: e.message };
      }
    }),
  );
}

// 저장소 경로와 파일 경로에 들어가는 값은 형식을 확인한다 (경로 탈출 방지).
function checkName(v, what) {
  if (typeof v !== "string" || !/^[\w.-]+$/.test(v) || v === "." || v === "..") throw new Error(`${what} 형식이 올바르지 않습니다: ${v}`);
}

export async function listSessions(cfg, machine, { limit = 20 } = {}) {
  checkName(machine, "컴퓨터 이름");
  const { store, root } = await open(cfg);
  const index = await readIndex(cfg, store, root, machine);
  const all = Object.values(index.sessions);
  if (!all.length) {
    const names = await store.list(at(root, "machines"));
    if (!names.includes(machine)) throw new Error(`'${machine}' 의 세션이 저장소에 없습니다. 저장소에 있는 컴퓨터: ${names.join(", ") || "(없음)"}`);
  }
  all.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const top = all.slice(0, limit);
  const batons = await Promise.all(top.map((s) => readBaton(cfg, store, root, s.sessionId)));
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
  const { store, root } = await open(cfg);
  const index = await readIndex(cfg, store, root, machine);
  const meta = index.sessions[sessionId];
  if (!meta) throw new Error(`'${machine}' 에 세션 ${sessionId} 가 없습니다.`);
  const parts = [];
  for (let i = 0; i < meta.parts; i++) {
    const p = await getFile(cfg, store, partKey(root, machine, sessionId, i));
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
  const prevHolder = (await readBaton(cfg, store, root, sessionId))?.holder ?? machine;
  const baton = await setBaton(cfg, store, root, sessionId, { from: prevHolder });

  // 이 PC 이름 아래로 바로 올려 두고, 로컬 상태도 맞춰 다음 턴에는 바뀐 조각만 올라가게 한다.
  const sk = stateKey(cfg, store, sessionId);
  const state = loadState();
  const own = await readIndex(cfg, store, root, cfg.machine);
  const prev = cfg.machine === machine && sameRoot(state[sk], root) ? state[sk] : null;
  const { hashes } = await uploadChunks(cfg, store, root, cfg.machine, sessionId, buf, prev);
  const st = fs.statSync(dest);
  own.sessions[sessionId] = { ...meta, machine: cfg.machine, cwd, bytes: st.size, parts: hashes.length, updatedAt: new Date().toISOString(), restoredFrom: machine };
  await writeIndex(cfg, store, root, cfg.machine, own);
  state[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes, root };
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
  const { store, root } = await open(cfg);
  const prev = await readBaton(cfg, store, root, sessionId);
  // 다음 턴에 이 PC의 기록 전체를 다시 올리도록 로컬 상태를 지운다.
  const state = loadState();
  delete state[stateKey(cfg, store, sessionId)];
  saveState(state);
  return setBaton(cfg, store, root, sessionId, { from: prev?.holder ?? null });
}

// ---------- 연결 코드 ----------
//
// 다른 PC를 연결할 때 옮기는 한 줄짜리 비밀 값. 저장소 종류·이름·주소와 암호화 키가 들어 있다.
// 명령 인자로 넘기지 않는다 (셸 기록·프로세스 목록에 남는다). `tensei join` 이 숨김 입력이나 stdin 으로 받는다.
//   tensei-secret:v1:<base64url(JSON)>

const CODE_PREFIX = "tensei-secret:v1:";
export const CODE_HELP = "연결 코드를 읽지 못했습니다. 처음 설정한 PC에서 `tensei link` 로 나온, tensei-secret:v1: 로 시작하는 한 줄을 그대로 붙여 넣으세요.";

export function connectCode(cfg = loadConfig()) {
  if (!cfg.backend) throw new Error("먼저 저장소를 설정하세요.");
  const body = { backend: cfg.backend, ...(cfg.repo ? { repo: cfg.repo } : {}), ...(cfg.host ? { host: cfg.host } : {}), ...(cfg.key ? { key: cfg.key } : {}) };
  return CODE_PREFIX + Buffer.from(JSON.stringify(body)).toString("base64url");
}

export function parseConnectCode(text) {
  // 터미널에서 줄바꿈되어 복사됐을 수 있으니 공백을 모두 빼고 찾는다.
  const m = String(text ?? "").replace(/\s+/g, "").match(/tensei-secret:v1:([A-Za-z0-9_-]+)/);
  if (!m) throw new Error(CODE_HELP);
  let o;
  try {
    o = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
  } catch {
    throw new Error("연결 코드가 잘렸거나 바뀌었습니다. 처음 설정한 PC에서 한 줄 전체를 다시 복사하세요.");
  }
  if (!["github", "gitlab", "folder"].includes(o?.backend)) throw new Error(CODE_HELP);
  for (const f of ["repo", "host", "key"]) if (o[f] !== undefined && typeof o[f] !== "string") throw new Error(CODE_HELP);
  return { backend: o.backend, repo: o.repo, host: o.host, key: o.key };
}

// 다른 PC에서 실행할 명령. 키는 들어 있지 않다 (실행하면 연결 코드를 묻는다).
export function joinCommand(cfg = loadConfig()) {
  if (!cfg.backend) throw new Error("먼저 저장소를 설정하세요.");
  return `tensei join --machine <다른-PC-이름>${cfg.backend === "folder" ? ' --store "<그 PC에서 같은 폴더의 경로>"' : ""}`;
}

export function linkInfo(cfg = loadConfig()) {
  return { code: connectCode(cfg), command: joinCommand(cfg), encrypted: !!cfg.key };
}

// ---------- 설정 (CLI 와 대시보드가 함께 쓴다) ----------

// opts: { machine, backend, repo?, host?, store?, key?, encrypt?, join?, connect? }
// connect: 연결 코드. 있으면 backend/repo/host/key 를 거기서 읽고 join 으로 다룬다.
// join: 다른 PC가 이미 쓰는 저장소에 연결. 저장소를 새로 만들지 않고, 지금 키와 맞는지 확인한다.
// encrypt: 기본 켜짐. false 는 폴더 저장소에서만 쓸 수 있다.
export async function setup(opts) {
  const { resolveRepo } = await import("./stores.mjs");
  const prev = loadConfig();
  const link = opts.connect ? parseConnectCode(opts.connect) : null;
  const join = !!(link || opts.join);
  const machine = (opts.machine || prev.machine || "").trim();
  const backend = link?.backend ?? opts.backend;
  if (!machine || !/^[\w.-]+$/.test(machine)) throw new Error("machine 이름은 영문·숫자·-_. 만 쓸 수 있습니다.");
  if (!["github", "gitlab", "folder"].includes(backend)) throw new Error("저장소 종류는 github, gitlab, folder 중 하나입니다.");
  if (backend === "folder" && !opts.store) throw new Error("동기화 폴더 경로를 입력하세요 (--store).");
  if (backend !== "folder" && opts.encrypt === false) throw new Error("GitHub/GitLab 저장소는 항상 암호화합니다. --no-encrypt 는 동기화 폴더에서만 쓸 수 있습니다.");
  const passedKey = (link ? link.key : opts.key)?.trim() || null;
  // 연결 코드에 키가 없으면 암호화 없이 쓰는 폴더다. 그 밖의 연결에는 키가 꼭 있어야 한다.
  if (join && !passedKey && !(link && backend === "folder")) throw new Error(LINK_HELP);
  const host = (link ? link.host : opts.host)?.trim() || undefined;
  const repoIn = (link ? link.repo : opts.repo)?.trim() || undefined;
  const repo = backend === "folder" ? undefined : await resolveRepo({ backend, repo: repoIn, host });
  const store = backend === "folder" ? path.resolve(opts.store) : undefined;

  // 키: 넘겨받은 키 > 이미 있는 키 (연결할 때는 넘겨받은 키만). 설정을 저장하기 전에 저장소를 먼저 확인한다.
  let key = join ? passedKey : passedKey || prev.key || null;
  const s = openStore({ backend, repo, host, store, key });
  const made = await s.ensure({ create: !join });
  const marker = made === "exists" ? await readMarker(s) : null;
  const all = made === "exists" ? await s.list(at(marker?.root ?? "", "machines")) : [];
  const others = all.filter((m) => m !== machine);
  const who = others.join(", ");

  let plain = false;
  if (marker) {
    // 키를 한 번이라도 정한 저장소: 표식으로 키를 확인한다.
    if (!key) throw new Error(`${who ? `이 저장소에는 이미 ${who} 의 암호화된 백업이 있습니다.` : "이 저장소는 암호화되어 있습니다."} ${LINK_HELP}`);
    if (!proofOk(marker, key)) throw new Error(KEY_MISMATCH);
  } else if (all.length) {
    // 0.1 에서 쓰던 저장소: 다른 PC의 기록을 읽어 키를 확인한다.
    plain = await checkLegacyKey({ backend, repo, host, store, key }, s, all, who);
  }

  // 비어 있는 저장소에서만 새 키를 만든다. 암호화는 기본으로 켠다.
  let createdKey = false;
  if (plain) key = null; // 암호화 없이 쓰는 폴더에 섞어 쓰지 않는다. 켜려면 `tensei rekey`.
  else if (!key && opts.encrypt !== false) {
    key = newKey();
    createdKey = true;
  }
  // 키 표식이 없으면 만든다 (새 저장소, 또는 0.1 에서 쓰던 저장소). 위에서 키를 확인한 뒤라 안전하다.
  if (key && !marker) await writeMarker(s, key, newKeyId(), "");
  const cfg = saveConfig({ machine, backend, store, repo, host }, key);
  if (key) {
    const state = loadState();
    delete state[keyOkKey(s)];
    saveState(state);
  }
  return { machine: cfg.machine, backend, label: s.label, created: made === "created", encrypted: !!key, createdKey, plainStore: plain, otherMachines: others };
}

const LINK_HELP =
  "이미 쓰고 있는 저장소에 연결하려면 연결 코드가 필요합니다. 그 저장소를 쓰는 PC에서 `tensei link` 를 실행하거나 대시보드의 '다른 PC 연결'을 눌러 연결 코드를 받고, 이 PC에서 `tensei join --machine <이 PC 이름>` 을 실행해 붙여 넣으세요.";
const KEY_MISMATCH =
  "키가 이 저장소와 맞지 않습니다. 연결 코드를 끝까지 그대로 옮겼는지 확인하세요. 다른 PC에서 키를 바꿨다면(tensei rekey) 그 PC에서 `tensei link` 로 새 연결 코드를 받아야 합니다.";

// 표식이 없는(0.1 에서 만든) 저장소에서 키를 확인한다. 키 없이 넘어가면 새 키가 만들어져 서로의 기록을 읽지 못하게 된다.
// 반환: 암호화 없이 쓰는 폴더면 true.
async function checkLegacyKey(cfg, store, machines, who) {
  for (const m of machines) {
    const enc = await store.read(`${indexRel(m)}.enc`);
    if (enc) {
      if (!cfg.key) throw new Error(`이 저장소에는 이미 ${who || m} 의 암호화된 백업이 있습니다. ${LINK_HELP}`);
      try {
        decrypt(enc, cfg.key);
      } catch {
        throw new Error(KEY_MISMATCH);
      }
      return false;
    }
    if (await store.read(indexRel(m))) {
      if (isRemote(cfg)) throw new Error(`이 저장소에는 암호화되지 않은 기록이 있습니다 (${m}). GitHub/GitLab 저장소에는 암호문만 둘 수 있습니다.`);
      return true;
    }
  }
  if (isRemote(cfg) && !cfg.key && who) throw new Error(`이 저장소에는 이미 ${who} 의 백업이 있습니다. ${LINK_HELP}`);
  return false;
}

// ---------- 키 교체 ----------
//
// 1. 예전 위치의 파일 목록을 한 번에 읽는다 (하위 폴더까지, 개수 제한 없이).
// 2. 모든 컴퓨터의 조각·인덱스·바통을 지금 키로 읽어, 새 키로 새 위치(k/<새 키 ID>/...)에 쓴다.
//    GitHub·GitLab 은 여러 파일을 커밋 하나로 묶어 보낸다 (파일마다 커밋하면 요청 한도에 금방 걸린다).
//    요청 한도에 걸리면 알려 준 시간만큼 기다렸다가 이어 간다.
//    tensei 형식이 아닌 이름(동기화 서비스의 충돌 사본 등)은 옮기지 않는다. 멈추지 않고 결과에 이름을 알린다.
//    인덱스·바통을 하나라도 읽지 못하면 여기서 멈춘다. 표식은 그대로라 예전 키와 예전 파일로 계속 쓸 수 있다.
// 3. 새 위치의 인덱스를 새 키로 다시 읽어 확인한다.
// 4. 표식(tensei-key.json)을 새 키 ID·새 위치로 바꾼다. 이 한 번의 쓰기로 전환된다.
// 5. 이 PC의 키를 새 키로 바꾼다 (예전 키는 key.prev). 4와 5 사이에 끊기면 다음 실행 때 key.pending 으로 마저 바꾼다.
// 6. 예전 위치를 통째로 비운다. 옮긴 파일뿐 아니라 충돌 사본·남은 조각·평문 바통, 그 사이 늦게 올라온 파일까지.
//    암호화 없이 쓰던 폴더라면 평문이 남지 않게 하려는 것이다. 실패해도 데이터는 새 위치에 있으므로 괜찮다.
//    예전 위치: root "" 면 machines/ 와 batons/ 아래만, 아니면 k/<예전 키 ID>/ 아래 전체. 그 밖의 파일(README 등)은 건드리지 않는다.
// 예전 키를 가진 PC는 표식이 풀리지 않으므로 올리지 않고 다시 연결하라고 안내한다.
// 암호화 없이 쓰던 폴더에서 실행하면 그대로 암호화를 켜는 것이 된다.

const isName = (v) => /^[\w.-]+$/.test(v) && v !== "." && v !== "..";
const oldFilesOf = async (store, root) => (root ? store.listAll(root) : [...(await store.listAll("machines")), ...(await store.listAll("batons"))]);
// 한 번에 모아 보낼 크기 (메모리에 저장소 전체를 올리지 않기 위해)
const REKEY_FLUSH_FILES = 50;
const REKEY_FLUSH_BYTES = 4 * 1024 * 1024;

export async function rekey(cfg, { onProgress = () => {} } = {}) {
  if (process.env.TENSEI_KEY) throw new Error("TENSEI_KEY 환경 변수로 키를 쓰는 중에는 키를 바꿀 수 없습니다. 환경 변수를 지우고 다시 실행하세요.");
  if (!cfg.backend) throw new Error("먼저 저장소를 설정하세요.");
  const store = openStore(cfg, { patient: { onWait: (ms) => onProgress({ phase: "wait", ms }) } });
  const { root: oldRoot } = await keyContext(cfg, store); // 이 PC가 예전 키를 갖고 있으면 여기서 멈춘다.

  const newK = newKey();
  const keyId = newKeyId();
  const newRoot = `k/${keyId}`;
  const ncfg = { ...cfg, key: newK };
  writeSecret(KEY_PENDING_PATH, newK);
  const rel = (p) => p.slice(at(oldRoot, "").length);

  const sources = new Set(); // 예전 위치에서 옮긴 파일 (나머지는 정리할 때 '옮기지 않은 파일'로 알린다)
  const missing = []; // 인덱스에는 있는데 저장소에 없는 조각
  const staged = []; // 새 위치에 쓴 파일 (중단하면 지운다)
  let pending = [], pendingBytes = 0, copied = 0;
  const flush = async () => {
    if (!pending.length) return;
    const ops = pending;
    pending = [];
    pendingBytes = 0;
    staged.push(...ops.map((o) => o.path));
    await store.writeBatch(ops, COMMIT_MESSAGE);
    copied += ops.length;
    onProgress({ phase: "copy", done: copied });
  };
  const put = async (r, buf) => {
    pending.push({ path: encName(ncfg, at(newRoot, r)), buf: encrypt(buf, newK), fresh: true });
    pendingBytes += buf.length;
    if (pending.length >= REKEY_FLUSH_FILES || pendingBytes >= REKEY_FLUSH_BYTES) await flush();
  };

  const machines = [];
  try {
    const machineNames = new Set(), batonIds = new Set();
    for (const f of await oldFilesOf(store, oldRoot)) {
      const [top, name] = rel(f).split("/");
      if (top === "machines" && isName(name)) machineNames.add(name);
      if (top !== "batons") continue;
      const m = name.match(/^(.+)\.json(\.enc)?$/);
      if (m && isName(m[1])) batonIds.add(m[1]);
    }
    for (const m of [...machineNames].sort()) {
      const idx = await getFileNamed(cfg, store, indexKey(oldRoot, m)); // 못 풀면 오류 → 전체 중단
      if (!idx) continue; // 인덱스 없는 폴더 (충돌 사본만 남은 경우 등)
      sources.add(idx.name);
      const index = JSON.parse(idx.buf.toString("utf8"));
      for (const s of Object.values(index.sessions)) {
        checkName(s.sessionId, "세션 ID");
        for (let i = 0; i < s.parts; i++) {
          const p = await getFileNamed(cfg, store, partKey(oldRoot, m, s.sessionId, i));
          if (!p) {
            missing.push(at(oldRoot, partRel(m, s.sessionId, i)));
            continue;
          }
          sources.add(p.name);
          await put(partRel(m, s.sessionId, i), p.buf);
        }
      }
      await put(indexRel(m), idx.buf);
      machines.push(m);
    }
    for (const id of [...batonIds].sort()) {
      sources.add(batonKey(oldRoot, id)).add(`${batonKey(oldRoot, id)}.enc`);
      const b = await readBaton(cfg, store, oldRoot, id);
      if (b) await put(batonRel(id), Buffer.from(JSON.stringify(b, null, 2)));
    }
    await flush();
    for (const m of machines) await readIndex(ncfg, store, newRoot, m);
  } catch (e) {
    // 표식은 아직 그대로다. 새 위치에 써 둔 것만 치운다 (실패해도 아무도 읽지 않는 파일이라 괜찮다).
    await store.writeBatch(staged.map((p) => ({ path: p, remove: true })), COMMIT_MESSAGE).catch(() => {});
    fs.rmSync(KEY_PENDING_PATH, { force: true });
    throw new Error(`키를 바꾸지 못했습니다. 저장소의 키는 그대로이니 지금 키를 계속 쓰면 됩니다. (${e.message})`);
  }

  await writeMarker(store, newK, keyId, newRoot);
  promotePendingKey(newK);
  const state = loadState();
  state[keyOkKey(store)] = `${keyId}:${localFingerprint(newK)}`;
  saveState(state);

  // 예전 위치 비우기. 목록을 다시 읽어, 옮기는 동안 늦게 올라온 파일도 함께 지운다.
  onProgress({ phase: "cleanup" });
  let old = [], leftover = [];
  try {
    old = await oldFilesOf(store, oldRoot);
    await store.writeBatch(old.map((p) => ({ path: p, remove: true })), COMMIT_MESSAGE);
  } catch {
    leftover = await oldFilesOf(store, oldRoot).catch(() => old);
  }
  const left = new Set(leftover);
  const removed = old.filter((p) => !left.has(p));
  return {
    keyId,
    machines,
    files: copied,
    removed: removed.length,
    // 옮기지 않고 지운 파일 (동기화 충돌 사본, 인덱스에 없는 조각, tensei 형식이 아닌 이름 등)
    extra: removed.filter((p) => !sources.has(p)),
    // 지우지 못하고 예전 위치에 남은 파일 (예전 키로 암호화됐거나, 암호화 없이 쓰던 폴더라면 평문)
    leftover,
    missing,
    wasEncrypted: !!cfg.key,
    ...linkInfo(ncfg),
  };
}

export { openStore };
