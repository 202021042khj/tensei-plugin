// Tensei sync 핵심 로직. Node 기본 모듈만 쓴다.
//
// 저장소 안의 구조 (GitHub / GitLab 저장소, 또는 폴더):
//   tensei-key.json                                           ← 키 표식: 지금 키의 ID, 파일이 있는 위치(root), 키 확인용 암호문
//   <root>/machines/<machine>/index.json(.enc)                ← 그 PC의 세션 목록 (목록 보기는 이 파일 하나만 읽는다)
//   <root>/machines/<machine>/sessions/<id>/0000.br(.enc)     ← 대화 기록을 256KB 조각으로 나눠 brotli 로 압축한 것
//                                                                (0.1 과 0.2 초기에 올린 세션은 압축하지 않은 0000.part(.enc). 아래 '조각 형식')
//   <root>/batons/<id>.json(.enc)                             ← 지금 이 세션을 이어가는 PC
//                                                                (root "" 에서는 0.1 PC용 평문 자리표시 batons/<id>.json 도 둔다. 아래 '바통' 참고)
//   <root>/deleted.json(.enc)                                 ← 저장소에서 지운 세션·PC 기록 (자동 백업이 되살리지 않게. 아래 '지우기')
//
// root 는 처음엔 "" (저장소 맨 위, 0.1 과 같은 위치)이고, 키를 바꾸면(tensei rekey) "k/<키 ID>" 로 옮긴다.
// 새 위치에 새 키로 모두 써 둔 뒤 표식 한 파일만 바꿔서, 도중에 끊겨도 예전 키와 예전 파일이 그대로 남는다.
//
// 대화 기록은 끝에 줄이 붙기만 하므로, 백업할 때마다 바뀐 마지막 조각만 다시 올린다.
// Git 저장소가 백업마다 대화 전체를 이력으로 쌓아 불어나는 것을 막기 위해서다.
// GitHub·GitLab 에는 한 번의 백업(여러 세션의 조각 + 인덱스 + 바통)을 커밋 하나로 올린다.
// 자동 백업은 턴마다가 아니라 정한 간격(기본 1시간)마다 한 번이다 (아래 '자동 백업 간격', lib/uploader.mjs).
//
// 큰 세션은 올리는 데 오래 걸린다. 그래서 (lib/uploader.mjs)
//   - 훅은 백그라운드 업로드 프로세스에 넘기고 바로 끝난다.
//   - 조각이 올라갈 때마다 진행 상황을 로컬에 적어, 끊겨도 다음에 이어서 올린다.
//   - 인덱스(세션 목록)는 세션이 다 올라간 뒤에만 쓴다. 목록에 보이는 세션은 늘 이어받을 수 있다.
//
// 원칙: 대화 기록만 옮긴다. 로그인 정보·설정 파일은 절대 건드리지 않는다.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { openStore, checkHost } from "./stores.mjs";
import { HOME, QUEUE_DIR, WORKER_LOCK, lockHolder, readJson, sleep, writeJson, withLock } from "./local.mjs";
import { coded, msgError, withMsg } from "./errors.mjs";
import { SUPPORTED, normalizeLang, resolveLang, t as tx } from "./i18n.mjs";

export const CHUNK = 256 * 1024;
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
    // 자동 백업 간격(분). 0 이면 자동 백업을 하지 않는다 (직접 올릴 때만). 값이 이상하면 기본값.
    interval: validInterval(file.interval) ? file.interval : DEFAULT_INTERVAL,
    // 플러그인 메시지(훅 알림·CLI·MCP 결과)의 언어: "ko" | "en" | "auto" (auto 는 lib/i18n.mjs 의 순서로 정한다)
    lang: normalizeLang(file.lang) ?? "auto",
  };
}

// ---------- 자동 백업 간격 ----------
//
// 훅은 턴마다 올리지 않는다. 턴마다 커밋하면 GitHub 이 자동화 남용으로 볼 수 있어서다.
// 저장소마다 마지막 자동 백업에서 이 간격이 지났을 때만, 이 PC의 바뀐 세션을 모두 커밋 하나로 올린다 (lib/uploader.mjs).
// 0 = 자동 백업 끔. 직접 올리기(`tensei upload`, 대시보드의 '지금 올리기')는 간격과 상관없이 바로 한다.

export const DEFAULT_INTERVAL = 60;
export const INTERVAL_MIN = 15;
export const INTERVAL_MAX = 1440;
const validInterval = (v) => Number.isInteger(v) && (v === 0 || (v >= INTERVAL_MIN && v <= INTERVAL_MAX));

// 사람이 넣은 값(문자열이나 숫자)을 확인해 분 단위 정수로 돌려준다.
export function parseInterval(v) {
  const s = String(v ?? "").trim();
  const n = /^\d+$/.test(s) ? Number(s) : NaN;
  if (!validInterval(n)) throw coded("INTERVAL_INVALID", "err.intervalInvalid", { min: INTERVAL_MIN, max: INTERVAL_MAX }, { value: s });
  return n;
}

export function intervalLabel(min) {
  if (!min) return tx("interval.off");
  if (min === 1440) return tx("interval.daily");
  if (min % 60 === 0) return tx("interval.hours", { n: min / 60 });
  return tx("interval.minutes", { n: min });
}

// config.json 의 interval 만 바꾼다 (다른 설정은 그대로).
export function saveInterval(v) {
  const interval = parseInterval(v);
  const file = readJson(CONFIG_PATH, {}) ?? {};
  if (!file.backend && !file.store) throw coded("NOT_CONFIGURED", "err.notConfiguredInit");
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...file, interval }, null, 2));
  return interval;
}

// ---------- 메시지 언어 ----------
//
// `tensei config --lang ko|en|auto`, 대시보드가 쓴다. config.json 의 lang 만 바꾸며, 저장소를 설정하기 전에도 된다.
export function saveLang(v) {
  const s = String(v ?? "").trim().toLowerCase();
  const lang = s === "auto" ? "auto" : SUPPORTED.includes(s) ? s : null;
  if (!lang) throw coded("LANG_INVALID", "err.langInvalid", { value: String(v ?? "").slice(0, 20) });
  const file = readJson(CONFIG_PATH, {}) ?? {};
  if (lang === "auto") delete file.lang;
  else file.lang = lang;
  fs.mkdirSync(HOME, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(file, null, 2));
  return lang;
}

// 지금 메시지 언어와 그 까닭. opts 는 resolveLang 의 것 (작업 폴더, 대화 기록, 세션 안인지).
// 반환: { setting: "ko" | "en" | "auto", lang, source }
export function langInfo(opts = {}, cfg = loadConfig()) {
  const r = resolveLang({ setting: cfg.lang, claudeHome: cfg.claudeHome, cwd: process.cwd(), ...opts });
  return { setting: cfg.lang, lang: r.lang, source: r.source };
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
  if (!machine || !/^[\w.-]+$/.test(machine)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalid");
  fs.mkdirSync(HOME, { recursive: true });
  // 저장소를 다시 설정해도 자동 백업 간격과 메시지 언어는 그대로 둔다.
  const prev = readJson(CONFIG_PATH, {}) ?? {};
  const kept = prev.interval;
  const lang = normalizeLang(prev.lang);
  const cfg = { machine, backend, ...(store ? { store: path.resolve(store) } : {}), ...(repo ? { repo } : {}), ...(host ? { host } : {}), ...(validInterval(kept) ? { interval: kept } : {}), ...(lang ? { lang } : {}) };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  if (key) writeSecret(KEY_PATH, key);
  // 암호화 없이 쓰는 저장소로 바꿨다면, 남아 있던 키가 다시 쓰이지 않게 옆으로 치운다 (지우지 않는다).
  else if (fs.existsSync(KEY_PATH)) fs.renameSync(KEY_PATH, `${KEY_PATH}.unused-${Date.now()}`);
  return cfg;
}

// ---------- 로컬 상태 (변경 없는 턴은 네트워크 없이 건너뛰기 위해) ----------

// state.json: 세션마다 마지막으로 다 올린 기록 { bytes, mtimeMs, hashes, root, fmt } 와 키 확인 캐시.
// 여러 프로세스(백그라운드 업로드, 대시보드, 훅)가 함께 고치므로, 고칠 때마다 새로 읽고 곧바로 쓴다 (오래 들고 있지 않는다).

export function loadState() {
  return readJson(STATE_PATH, {}) ?? {};
}

function updateState(fn) {
  const s = loadState();
  fn(s);
  writeJson(STATE_PATH, s);
}

export const stateKey = (cfg, store, id) => `${store.kind}:${store.label}:${cfg.machine}:${id}`;
// 캐시된 조각 해시는 같은 위치(root)에 올린 것일 때만 믿는다. 키를 바꿔 위치가 옮겨졌으면 처음부터 다시 올린다.
const sameRoot = (prev, root) => !!prev && (prev.root ?? "") === root;

// 올리는 중인 세션의 진행 상황: uploads/<세션 키 해시>.json
//   { root, fmt, landed: { <조각 번호>: { h, blob? } }, running: { done, total, at, pid } | null, last, doneFor }
//   landed: 저장소에 이미 올라간 조각 (인덱스에는 아직 반영 전). GitHub 은 커밋 전 blob 의 sha 다.
//   last, doneFor: 백그라운드 업로드의 마지막 결과 (lib/uploader.mjs 가 쓰고, 훅이 읽어 알린다).
// 이 파일은 그 세션을 올리는 프로세스 하나만 쓴다 (백그라운드 업로드는 하나만 돈다).
export const progressFile = (sk) => path.join(HOME, "uploads", `${crypto.createHash("sha256").update(sk).digest("hex").slice(0, 24)}.json`);
export const loadProgress = (sk) => readJson(progressFile(sk), null);
export function updateProgress(sk, fn) {
  const p = loadProgress(sk) ?? {};
  fn(p);
  writeJson(progressFile(sk), p);
  return p;
}
// 인덱스(세션 목록)를 읽고 고쳐 쓰는 동안 잡는 잠금. 백그라운드 업로드와 이어받기가 서로의 세션을 지우지 않게 한다.
const INDEX_LOCK = "index";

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
  if (!pass) throw coded("NO_KEY", "err.noKey");
  const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48);
  const key = crypto.scryptSync(pass, salt, 32);
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(buf.subarray(48)), d.final()]);
  } catch {
    throw coded("DECRYPT_FAILED", "err.decryptFailed");
  }
}

// 암호화 여부에 따라 이름 끝에 .enc 를 붙여 쓴다.
function encName(cfg, k) {
  return cfg.key ? `${k}.enc` : k;
}

// 실제로 읽은 파일 이름(name)도 돌려준다. 키를 바꾼 뒤 예전 파일을 지울 때 쓴다.
// 키가 있으면 암호문(.enc)만 읽는다. 0.1 도 키가 있으면 늘 .enc 로 썼으므로 예전 기록은 그대로 읽힌다.
// 평문 인덱스·조각을 받아 주면, 키 없이 저장소에 쓸 수만 있는 사람(새어 나간 토큰, 동기화 폴더를 보는 기기)이
// .enc 를 지우고 평문을 넣어 가짜 대화를 이어받게 할 수 있다 (이어받은 뒤에는 진짜 키로 다시 암호화돼 구분할 수 없다).
// 키가 없는 PC(암호화 없이 쓰는 폴더)는 평문을 읽고, .enc 가 있으면 키가 없다고 알린다.
// raw: 저장소에 있는 그대로의 바이트 (암호문). 그 사이 다른 PC가 바꿨는지 견줄 때 쓴다.
async function getFileNamed(cfg, store, k) {
  const enc = await store.read(`${k}.enc`);
  if (enc) return { buf: decrypt(enc, cfg.key), name: `${k}.enc`, raw: enc };
  if (cfg.key) return null;
  const plain = await store.read(k);
  return plain ? { buf: plain, name: k, raw: plain } : null;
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

// ---------- 조각 형식 ----------
//
// "br": 조각(원문 256KB)마다 brotli 로 압축한 뒤 암호화한다. 암호화는 늘 마지막 단계다 (압축 → 암호화).
//   이름은 0000.br(.enc) 이고, 인덱스의 세션 정보에 chunkFormat: "br" 을 적는다.
// 표시가 없는 세션은 예전(0.1, 0.2 초기) 형식: 압축하지 않은 0000.part(.enc). 그대로 읽는다.
// 이름을 달리 한 까닭: 예전 tensei 는 압축된 조각을 원문으로 잘못 이어 붙이지 않고 '조각이 없다'고 멈춘다.
// 조각은 원문 기준 고정 위치(256KB 마다)로 나누므로, 대화가 이어지면 여전히 마지막 조각만 바뀐다.
// 예전 형식 세션을 이 PC가 다시 올릴 때는 새 형식으로 모두 올리고, 같은 커밋에서 예전 조각을 지운다.
export const FORMAT = "br";
const brRel = (m, id, i) => `machines/${m}/sessions/${id}/${String(i).padStart(4, "0")}.br`;

function pack(raw) {
  const z = zlib.constants;
  return zlib.brotliCompressSync(raw, { params: { [z.BROTLI_PARAM_MODE]: z.BROTLI_MODE_TEXT, [z.BROTLI_PARAM_QUALITY]: 5, [z.BROTLI_PARAM_SIZE_HINT]: raw.length } });
}

function unpack(buf) {
  try {
    // 조각 하나는 원문 256KB 를 넘지 않는다. 그보다 크게 풀리면 깨진 파일로 본다.
    return zlib.brotliDecompressSync(buf, { maxOutputLength: CHUNK });
  } catch {
    throw coded("CHUNK_CORRUPT", "err.chunkCorrupt");
  }
}

function needKey(cfg) {
  if (isRemote(cfg) && !cfg.key) throw coded("KEY_REQUIRED", "err.keyRequired");
}

// 저장소에 둘 모양으로: 조각은 압축 → 암호화, 그 밖(인덱스·바통)은 암호화만.
function sealChunk(cfg, raw) {
  needKey(cfg);
  return cfg.key ? encrypt(pack(raw), cfg.key) : pack(raw);
}
function sealFile(cfg, buf) {
  needKey(cfg);
  return cfg.key ? encrypt(buf, cfg.key) : buf;
}

// 조각 i 를 원문으로 읽는다. 없으면 null.
async function readChunk(cfg, store, root, machine, meta, i) {
  if (meta.chunkFormat === FORMAT) {
    const b = await getFile(cfg, store, at(root, brRel(machine, meta.sessionId, i)));
    return b && unpack(b);
  }
  return getFile(cfg, store, partKey(root, machine, meta.sessionId, i));
}

// 여러 개를 동시에 n 개까지 (GitHub 은 파일 하나 읽는 데 요청이 둘이라, 큰 세션을 차례로 읽으면 오래 걸린다)
async function mapPool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

// ---------- 키 표식 ----------
//
// tensei-key.json (평문): { v: 1, keyId, root, proof }
//   keyId: 키마다 새로 뽑는 임의 값 (키에서 만든 값이 아니다)
//   proof: "tensei-key:<keyId>" 를 그 키로 암호화한 것. 이걸 풀 수 있으면 지금 키를 가진 것이다.
// 다른 PC가 키를 바꾸면 이 PC의 키로는 proof 가 풀리지 않으므로, 예전 키로 올리지 않고 멈춘다.

// 문구: help.keyChanged (키가 바뀜), help.noKey (이 PC에 키가 없음). lib/messages/*

// params.reason "no-key": 키가 바뀐 것이 아니라 이 PC에 키가 없다 (대시보드가 다른 문구를 보여 준다).
export class KeyChangedError extends Error {
  constructor(key = "help.keyChanged", params) {
    super();
    withMsg(this, key);
    this.code = "KEY_CHANGED";
    if (params) this.params = params;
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
    throw coded("MARKER_UNREADABLE", "err.markerUnreadable", undefined, { file: MARKER });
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
  if (!cfg.key) throw new KeyChangedError("help.noKey", { reason: "no-key" });
  if (loadState()[keyOkKey(store)] !== `${marker.keyId}:${localFingerprint(cfg.key)}`) {
    if (!proofOk(marker, cfg.key)) {
      // 이 PC에서 키를 바꾸다 표식만 바꾸고 끊긴 경우: 새 키가 key.pending 에 있으면 마저 옮긴다.
      const pending = readSecret(KEY_PENDING_PATH);
      if (!pending || process.env.TENSEI_KEY || !proofOk(marker, pending)) throw new KeyChangedError();
      promotePendingKey(pending);
      cfg.key = pending;
    }
    updateState((s) => {
      s[keyOkKey(store)] = `${marker.keyId}:${localFingerprint(cfg.key)}`;
    });
  }
  return { root: marker.root, keyId: marker.keyId };
}

// 저장소를 열고 키를 확인한다. 대부분의 작업이 이걸로 시작한다.
async function open(cfg, opts) {
  const store = openStore(cfg, opts);
  const { root, keyId } = await keyContext(cfg, store);
  return { store, root, keyId };
}

// ---------- 대화 기록 읽기 ----------

export const NO_TITLE = "(제목 없음)";
export const TITLE_MAX = 80;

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
function extractCwd(text) {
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
  return (await readIndexFile(cfg, store, root, machine)).index;
}

// 반환: { index, name, raw }. raw 는 저장소에 있는 그대로의 바이트 (없으면 null).
// 인덱스를 고쳐 쓰는 쪽은 이걸 읽어 두고, 커밋 직전에 그대로인지 견준다 (아래 fileGuard).
async function readIndexFile(cfg, store, root, machine) {
  const f = await getFileNamed(cfg, store, indexKey(root, machine));
  return { index: f ? JSON.parse(f.buf.toString("utf8")) : { sessions: {} }, name: f?.name ?? encName(cfg, indexKey(root, machine)), raw: f?.raw ?? null };
}

const hasOwn = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);

// ---------- 고쳐 쓰기 전에 읽은 파일이 그대로인지 ----------
//
// 인덱스는 보통 그 PC만 고치지만, 다른 PC가 그 PC의 세션을 지우면(아래 '지우기') 두 PC가 같은 인덱스를 고친다.
// 그래서 인덱스(와 삭제 기록)를 읽고 고쳐 쓰는 쪽은 커밋 직전마다(beforeCommit) 저장소의 그 파일이 읽은 그대로인지,
// 또는 이 묶음이 막 쓴 것인지(폴더는 쓰기가 바로 닿는다) 확인한다. 아니면 STORE_CHANGED 로 멈추고, 부른 쪽이 처음부터 다시 한다.
// GitHub 은 브랜치를 옮기는 것이 fast-forward 일 때만 되므로, 그 사이 다른 PC가 커밋했으면 다시 만들면서 이 확인을 또 한다.
// entries: [{ name, allowed: [Buffer | null, ...] }] (null 은 '없음')

export class StoreChangedError extends Error {
  constructor() {
    super();
    withMsg(this, "err.storeChanged");
    this.code = "STORE_CHANGED";
  }
}

function fileGuard(store, entries) {
  return async () => {
    for (const { name, allowed } of entries) {
      const cur = await store.read(name);
      if (!allowed.some((a) => (a === null ? cur === null : !!cur && a.equals(cur)))) throw new StoreChangedError();
    }
  };
}

// STORE_CHANGED 면 잠깐 쉬었다가 처음부터 다시 (n 번까지)
async function retryChanged(fn, n = 3) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (e.code !== "STORE_CHANGED" || i >= n - 1) throw e;
      await sleep(200 + Math.random() * 600);
    }
  }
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

// 바통을 쓰는 파일들. 다른 쓰기와 같은 커밋에 넣을 수 있게 ops 로 돌려준다.
function batonOps(cfg, root, id, extra = {}) {
  const baton = { sessionId: id, holder: cfg.machine, at: new Date().toISOString(), ...extra };
  const json = (o) => Buffer.from(JSON.stringify(o, null, 2));
  const k = batonKey(root, id);
  // 암호화하는 저장소의 root "" 에서는 0.1 PC용 평문 자리표시를 함께 쓴다. 자리표시에는 컴퓨터 이름이 없다.
  const ops =
    cfg.key && !root
      ? [
          { path: `${k}.enc`, buf: encrypt(json(baton), cfg.key) },
          { path: k, buf: json({ sessionId: id, holder: STUB_HOLDER, at: baton.at, stub: true }) },
        ]
      : [{ path: encName(cfg, k), buf: sealFile(cfg, json(baton)) }];
  return { baton, ops };
}

async function setBaton(cfg, store, root, id, extra = {}) {
  const { baton, ops } = batonOps(cfg, root, id, extra);
  await store.writeBatch(ops, COMMIT_MESSAGE);
  return baton;
}

// ---------- 삭제 기록 ----------
//
// <root>/deleted.json(.enc): { v: 1, sessions: { <PC>: { <세션 ID>: <지운 시각> } }, machines: { <PC>: <지운 시각> } }
// 저장소에서 세션이나 PC를 지우면(`tensei delete`, 대시보드) 여기에 적는다. 그 PC의 자동 백업(훅·백그라운드 업로드)은 올리기 전에
// 이 파일을 읽어, 지운 세션은 다시 올리지 않고 지운 PC는 아무것도 올리지 않는다 (다른 PC에서 지웠어도 몰래 되살아나지 않게).
//   - 지운 세션을 일부러 다시 올리면(`tensei upload <ID>`, /tensei:upload, 대시보드의 '지금 올리기', 이어받기) 그 항목을 지우고 처음부터 다 올린다.
//   - 지운 PC는 그 PC에서 다시 연결하면(`tensei join --machine <이름>`) 그 항목을 지운다.
// 암호화하는 저장소에서는 이 파일도 암호화하므로 PC 이름·세션 ID 가 평문으로 남지 않는다. 키를 바꾸면(rekey) 함께 옮긴다.
// 오래 쌓이지 않게 세션 항목은 오래된 것부터 TOMB_MAX 개까지만 남긴다.

const TOMB_REL = "deleted.json";
const TOMB_MAX = 2000;

function cleanTomb(o) {
  const t = { v: 1, sessions: {}, machines: {} };
  for (const [m, ids] of Object.entries(o?.sessions ?? {})) {
    if (!isName(m) || !ids || typeof ids !== "object") continue;
    for (const [id, when] of Object.entries(ids)) if (isName(id) && typeof when === "string") (t.sessions[m] ??= {})[id] = when;
  }
  for (const [m, when] of Object.entries(o?.machines ?? {})) if (isName(m) && typeof when === "string") t.machines[m] = when;
  return t;
}

// 반환: { t, name, raw } (raw 는 저장소의 그대로, 없으면 null)
async function readTomb(cfg, store, root) {
  const f = await getFileNamed(cfg, store, at(root, TOMB_REL));
  let o = null;
  if (f) {
    try {
      o = JSON.parse(f.buf.toString("utf8"));
    } catch {
      throw coded("TOMB_UNREADABLE", "err.tombUnreadable", undefined, { file: TOMB_REL });
    }
  }
  return { t: cleanTomb(o), name: f?.name ?? encName(cfg, at(root, TOMB_REL)), raw: f?.raw ?? null };
}

const sessionGone = (t, m, id) => hasOwn(t.sessions[m], id);
const machineGone = (t, m) => hasOwn(t.machines, m);

// 삭제 기록을 쓰는 파일 하나 (다른 쓰기와 같은 커밋에 넣는다)
function tombOp(cfg, root, t) {
  const all = Object.entries(t.sessions).flatMap(([m, ids]) => Object.entries(ids).map(([id, when]) => [m, id, when]));
  if (all.length > TOMB_MAX) {
    all.sort((a, b) => a[2].localeCompare(b[2]));
    for (const [m, id] of all.slice(0, all.length - TOMB_MAX)) {
      delete t.sessions[m][id];
      if (!Object.keys(t.sessions[m]).length) delete t.sessions[m];
    }
  }
  return { path: encName(cfg, at(root, TOMB_REL)), buf: sealFile(cfg, Buffer.from(JSON.stringify(t))) };
}

// 지운 세션·PC 안내 (지금 언어로). 결과에는 msg 로 열쇠를 함께 남겨, 다른 언어로 다시 만들 수 있게 한다.
export const sessionDeletedHelp = () => tx("help.sessionDeleted");
export const machineDeletedHelp = (m) => tx("help.machineDeleted", { machine: m });

export class MachineDeletedError extends Error {
  constructor(machine) {
    super();
    withMsg(this, "help.machineDeleted", { machine });
    this.code = "MACHINE_DELETED";
    this.params = { machine };
  }
}

// ---------- 지운 것의 로컬 표시 ----------
//
// state.json 에 적어, 훅이 네트워크 없이 알아보게 한다 (지운 세션의 다음 턴마다 저장소를 읽지 않게).
//   세션: state[세션 키] = { deleted: true, at }   — 다 올린 기록(hashes)도 함께 없어진다 (저장소에 조각이 없으므로).
//   PC:   state["gone:<저장소 종류>:<저장소 이름>:<PC>"] = 지운 시각
// 진행 상황(uploads/), 알림 표시, 대기열의 그 세션도 치운다.

const goneKey = (store, machine) => `gone:${store.kind}:${store.label}:${machine}`;

// 이 PC에서 그 세션을 자동 백업하지 않을 까닭: "machine" (이 PC를 지움) | "session" (이 세션을 지움) | null
export function localGone(cfg, sessionId) {
  const store = openStore(cfg);
  const s = loadState();
  if (s[goneKey(store, cfg.machine)]) return "machine";
  return sessionId && s[stateKey(cfg, store, sessionId)]?.deleted ? "session" : null;
}

// 세션 하나의 로컬 파일 (진행 상황, 알림 표시). keepNotice: 마지막 결과(.seen 등 알림 표시)는 남긴다.
function forgetLocalFiles(sk, { keepNotice = false } = {}) {
  const base = progressFile(sk).replace(/\.json$/, "");
  for (const ext of keepNotice ? [] : [".seen", ".hint", ".running", ".gone"]) fs.rmSync(base + ext, { force: true });
  if (keepNotice) {
    updateProgress(sk, (p) => {
      p.landed = {};
      p.running = null;
      delete p.reviveOf;
    });
  } else fs.rmSync(base + ".json", { force: true });
}

function forgetQueued(sessionId) {
  let names = [];
  try {
    names = fs.readdirSync(QUEUE_DIR);
  } catch {
    return;
  }
  for (const f of names) if (sessionId === undefined || f === `${sessionId}.json` || f.startsWith(`${sessionId}.json.taken-`)) fs.rmSync(path.join(QUEUE_DIR, f), { force: true });
}

// 세션이 지워졌다고 적는다. fromHere: 이 PC에서 지웠다 (알림 표시·대기열까지 치운다).
function markSessionGone(sk, sessionId, { fromHere = false } = {}) {
  updateState((s) => {
    s[sk] = { deleted: true, at: new Date().toISOString() };
  });
  forgetLocalFiles(sk, { keepNotice: !fromHere });
  if (fromHere) forgetQueued(sessionId);
}

// 이 PC가 지워졌다고 적는다. 이 저장소에 올린 세션의 기록(hashes)과 진행 상황을 모두 지운다 (저장소에 더는 없다).
function markMachineGone(store, machine, { fromHere = false } = {}) {
  const prefix = `${store.kind}:${store.label}:${machine}:`;
  const keys = Object.keys(loadState()).filter((k) => k.startsWith(prefix));
  updateState((s) => {
    for (const k of keys) delete s[k];
    s[goneKey(store, machine)] = new Date().toISOString();
  });
  for (const k of keys) forgetLocalFiles(k, { keepNotice: !fromHere });
  if (fromHere) forgetQueued();
}

// 다시 연결했을 때: 지운 표시와, 그 PC가 예전에 올린 기록(hashes)을 지운다 (다음 백업은 처음부터 다 올린다).
function clearMachineGone(store, machine, { resetUploads }) {
  const prefix = `${store.kind}:${store.label}:${machine}:`;
  const keys = resetUploads ? Object.keys(loadState()).filter((k) => k.startsWith(prefix)) : [];
  updateState((s) => {
    delete s[goneKey(store, machine)];
    for (const k of keys) delete s[k];
  });
  for (const k of keys) forgetLocalFiles(k);
}

// ---------- 세션 올리기 ----------
//
// 여러 세션의 대화 기록을 이 PC(machine) 아래로 한 번에 올린다. 백업과 이어받기가 함께 쓴다.
// 자동 백업은 이 PC의 바뀐 세션을 모두 모아 커밋 하나로 보낸다 (턴마다·세션마다 커밋하지 않는다).
//   1. 세션마다 다 올린 기록(prev.hashes)과 달라진 조각만 고른다. 예전 형식으로 올렸던 세션이면 모두 새 형식으로.
//   2. 그중 지난번에 올리다 끊긴 조각(진행 상황의 landed)은 건너뛰고, 나머지를 올린다. 하나 올릴 때마다 진행 상황을 적는다.
//   3. 인덱스 잠금을 잡고 인덱스를 한 번 읽어 세션 정보를 모두 고친 뒤, 조각·인덱스·바통(extra)·지울 파일을 커밋 하나로 보낸다.
//      인덱스는 이 마지막 커밋에서만 바뀌므로, 목록에 보이는 세션은 늘 끝까지 올라가 있다.
//   4. 커밋 직전마다(GitLab 은 중간 커밋 때도) 키 표식을 다시 읽어, 올리기 시작할 때와 같은지 확인한다.
//      그 사이 키가 바뀌었으면(다른 PC의 `tensei rekey`) 예전 키·예전 위치로 쓰지 않고 KEY_CHANGED 로 멈춘다.
// items: [{ machine, sessionId, buf, prev, sk, makeMeta, extra?, onProgress? }] (machine 은 모두 같다)
// keyId: 올리기 시작할 때 확인한 키 표식의 keyId (표식이 없는 저장소면 null)
// 반환: items 순서대로 { hashes, meta, written(이번 커밋에 들어간 조각 수), committed(저장소를 바꿨는지) }
async function pushSessions(cfg, store, root, keyId, items) {
  const machine = items[0].machine;
  const chunkPath = (it, i) => encName(cfg, at(root, brRel(machine, it.sessionId, i)));
  for (const it of items) {
    it.parts = chunksOf(it.buf);
    it.hashes = it.parts.map(hash);
    it.committedHashes = it.prev?.fmt === FORMAT ? it.prev.hashes ?? [] : [];
    it.need = [];
    for (let i = 0; i < it.parts.length; i++) if (it.hashes[i] !== it.committedHashes[i]) it.need.push(i);
    let prog = loadProgress(it.sk);
    if (!prog || prog.root !== root || prog.fmt !== FORMAT || prog.kind !== store.kind) prog = { ...prog, root, fmt: FORMAT, kind: store.kind, landed: {} };
    it.landed = prog.landed ?? {};
    it.done = 0;
    it.total = it.need.length;
    it.save = () =>
      updateProgress(it.sk, (p) => {
        Object.assign(p, { root, fmt: FORMAT, kind: store.kind, landed: it.landed, running: { done: it.done, total: it.total, at: Date.now(), pid: process.pid } });
      });
    it.report = () => it.onProgress?.({ done: it.done, total: it.total });
  }
  // 인덱스를 읽은 뒤에만 채운다: 커밋 직전에 인덱스·삭제 기록이 읽은 그대로인지 (그 사이 다른 PC가 이 PC의 세션을 지웠는지)
  let guard = null;
  // 그 전, 조각을 쓰는 동안(폴더는 파일마다, GitLab 은 중간 커밋마다): 그 사이 이 PC나 올리는 세션이 지워졌으면 더 쓰지 않는다.
  //   이 PC가 지워졌으면 MACHINE_DELETED (부른 쪽이 이미 쓴 것을 치운다), 세션이 지워졌으면 STORE_CHANGED (다시 하며 올려 둔 조각을 치운다).
  const stillThere = async () => {
    const { t } = await readTomb(cfg, store, root);
    if (machineGone(t, machine)) throw new MachineDeletedError(machine);
    if (items.some((it) => !it.revive && sessionGone(t, machine, it.sessionId))) throw new StoreChangedError();
  };
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    beforeCommit: async () => {
      await assertSameKey(store, root, keyId);
      await (guard ?? stillThere)();
    },
    onLanded: (tag, info) => {
      if (typeof tag?.item !== "number") return;
      const it = items[tag.item];
      it.landed[tag.chunk] = { h: it.hashes[tag.chunk], ...info };
      it.done++;
      it.save();
      it.report();
    },
  });

  for (const it of items) {
    it.save();
    it.report();
  }
  try {
    for (const [j, it] of items.entries()) {
      for (const i of it.need) {
        const l = it.landed[i];
        if (l?.h === it.hashes[i]) {
          // 지난번에 올려 둔 조각 (GitHub 은 커밋 전 blob, GitLab 은 이미 커밋된 파일, 폴더는 이미 쓴 파일)
          batch.reuse(chunkPath(it, i), l);
          it.done++;
          continue;
        }
        await batch.put(chunkPath(it, i), sealChunk(cfg, it.parts[i]), { item: j, chunk: i });
      }
    }
  } finally {
    // 실패해도 이미 보낸 조각(GitHub 은 동시에 4개)이 끝나기를 기다린다. 그래야 올라간 조각이 모두 진행 상황에 적힌 뒤에
    // 이 업로드가 끝난다 (늦게 끝난 조각이 다음 업로드의 진행 상황을 덮어쓰거나, 적히지 않아 다시 올라가지 않게).
    await batch.flush().catch(() => {});
  }
  await batch.flush();

  return withLock(INDEX_LOCK, async () => {
    const { index, name: indexName, raw: indexRaw } = await readIndexFile(cfg, store, root, machine);
    // 인덱스 다음에 삭제 기록을 읽는다. 그 사이 다른 PC가 지웠으면 (둘은 커밋 하나로 함께 바뀐다) 여기서 보인다.
    const tomb = await readTomb(cfg, store, root);
    // 올리는 사이 이 PC가 지워졌다: 인덱스를 쓰지 않는다 (부른 쪽이 그 사이 쓴 조각·바통을 치운다).
    if (machineGone(tomb.t, machine)) throw new MachineDeletedError(machine);
    let revived = false;
    for (const it of items) {
      if (!sessionGone(tomb.t, machine, it.sessionId)) continue;
      // 올리기 시작한 뒤에 지워졌다: 지난번 기록에 기대 바뀐 조각만 올렸으므로 그대로 쓰면 반쪽 세션이 된다. 처음부터 다시.
      if (!it.revive) throw new StoreChangedError();
      delete tomb.t.sessions[machine][it.sessionId];
      if (!Object.keys(tomb.t.sessions[machine]).length) delete tomb.t.sessions[machine];
      revived = true;
    }
    const out = [];
    const extras = [];
    const removes = [];
    let changed = revived;
    for (const it of items) {
      const { sessionId, parts, need, extra = [] } = it;
      const old = index.sessions[sessionId];
      const meta = { ...it.makeMeta(old), sessionId, machine, bytes: it.buf.length, parts: parts.length, chunkFormat: FORMAT };
      const same = old && !need.length && !extra.length && ["bytes", "parts", "chunkFormat", "messages", "title", "titleSource", "cwd"].every((f) => old[f] === meta[f]);
      if (same) {
        out.push({ hashes: it.hashes, meta: old, written: 0, committed: false });
        continue;
      }
      if (old?.chunkFormat !== FORMAT) {
        // 예전 형식 조각을 지운다. 인덱스에 없더라도 (예전 훅이 올리다 끊긴 조각) 같은 번호 범위는 함께 치운다.
        for (let i = 0; i < Math.max(old?.parts ?? 0, parts.length); i++) removes.push(at(root, `${partRel(machine, sessionId, i)}.enc`), partKey(root, machine, sessionId, i));
      } else {
        // 기록이 줄었다면 남는 조각을 지운다 (드문 경우).
        for (let i = parts.length; i < Math.max(old.parts ?? 0, it.committedHashes.length); i++) removes.push(chunkPath(it, i));
      }
      index.sessions[sessionId] = meta;
      extras.push(...extra);
      changed = true;
      // written: 이번 커밋에 들어간 조각 수 (지난번에 올려 두었던 조각 포함)
      out.push({ hashes: it.hashes, meta, written: need.length, committed: true });
    }
    if (changed) {
      const sealed = sealFile(cfg, Buffer.from(JSON.stringify(index)));
      const tombW = revived ? tombOp(cfg, root, tomb.t) : null;
      guard = fileGuard(store, [
        { name: indexName, allowed: [indexRaw, sealed] },
        { name: tomb.name, allowed: [tomb.raw, ...(tombW ? [tombW.buf] : [])] },
      ]);
      // 바통(extra)은 확인(guard)을 세운 뒤에 쓴다. 폴더·GitLab 은 put 이 바로(중간 커밋으로) 닿을 수 있어,
      // 그 사이 이 세션·PC가 지워졌다면 지운 세션의 바통을 다시 만들지 않게 쓰기 전에 확인한다.
      for (const o of extras) await batch.put(o.path, o.buf, "extra");
      for (const p of removes) batch.remove(p);
      if (tombW) await batch.put(tombW.path, tombW.buf, "deleted");
      await batch.put(indexName, sealed, "index");
      await batch.commit();
    }
    return out;
  });
}

// 올리는 사이 키 표식이 바뀌지 않았는지. 바뀌었으면 예전 키·예전 위치로 쓰지 않는다.
async function assertSameKey(store, root, keyId) {
  const m = await readMarker(store);
  if ((m?.keyId ?? null) !== (keyId ?? null) || (m?.root ?? "") !== root) throw new KeyChangedError();
}

// pushSessions 를 부르고, 끝나면 진행 상황을 비운다.
// GitHub 에서 지난번에 만들어 둔 blob 이 없어졌으면 (오래 묵으면 GitHub 이 치운다) 처음부터 한 번 더 올린다.
async function pushSessionsFresh(cfg, store, root, keyId, items) {
  let r;
  try {
    try {
      r = await pushSessions(cfg, store, root, keyId, items);
    } catch (e) {
      if (e.code !== "TREE_FAILED") throw e;
      for (const it of items) {
        updateProgress(it.sk, (p) => {
          p.landed = {};
        });
      }
      r = await pushSessions(cfg, store, root, keyId, items);
    }
  } catch (e) {
    // 실패해도 '올리는 중' 표시는 지운다 (올려 둔 조각(landed)은 남겨 다음에 이어서 올린다).
    for (const it of items) {
      updateProgress(it.sk, (p) => {
        p.running = null;
      });
    }
    throw e;
  }
  for (const it of items) {
    updateProgress(it.sk, (p) => {
      p.landed = {};
      p.running = null;
    });
  }
  return r;
}

// ---------- 백업 (백그라운드 업로드, 또는 `tensei upload`) ----------

// 여러 세션을 커밋 하나로 올린다. entries: [{ sessionId, transcriptPath, cwd?, title?, revive? }]
// 반환: entries 순서대로 { status: "uploaded" | "unchanged" | "held-elsewhere" | "key-changed" | "no-transcript" | "deleted" | "machine-deleted", ... }
//   uploaded 일 때 label 은 저장소 이름(github.com/owner/repo 등)이다. 키·토큰은 들어 있지 않다.
//   written: 이번에 올린 조각 수 (0 이면 알릴 것이 없다), bytes/mtimeMs: 올린 대화 기록 파일의 크기·시각
//   key-changed: 다른 PC가 키를 바꿨다. 예전 키로 쓰면 아무도 못 읽는 파일이 생기므로 아무것도 올리지 않는다.
//   deleted: 이 세션은 저장소에서 지워졌다 (삭제 기록). 자동 백업은 되살리지 않는다.
//     revive: 사용자가 그 세션을 일부러 올렸다 (`tensei upload <ID>`, /tensei:upload, 대시보드). 삭제 기록을 지우고 처음부터 다 올린다.
//     revive 는 대화가 그대로여도 저장소를 본다 (다른 PC에서 지웠는지 이 PC는 모를 수 있다).
//   machine-deleted: 이 PC가 저장소에서 지워졌다. 다시 연결(`tensei join`)하기 전에는 아무것도 올리지 않는다.
// 저장소 오류(네트워크, 요청 한도 등)는 던진다. 커밋이 하나라 그때는 아무 세션도 올라가지 않은 것이다
// (끝까지 올린 조각은 진행 상황에 남아, 다음에 이어서 올린다).
// 올리는 사이 다른 PC가 이 PC의 세션을 지워 인덱스·삭제 기록이 바뀌었으면(STORE_CHANGED) 처음부터 다시 한다 (두 번까지).
// opts.onProgress({ sessionId, done, total }): 조각을 올릴 때마다. opts.patient: 요청 한도에 걸리면 기다렸다 이어 간다.
export async function backupMany(cfg, entries, { onProgress, patient } = {}) {
  const store = openStore(cfg, { patient });
  const results = new Map();
  const todo = [];
  for (const e of entries) {
    if (results.has(e.sessionId) || todo.some((t) => t.e.sessionId === e.sessionId)) continue;
    if (!e.sessionId || !e.transcriptPath || !fs.existsSync(e.transcriptPath)) {
      results.set(e.sessionId, { status: "no-transcript" });
      continue;
    }
    checkName(e.sessionId, "session");
    const st = fs.statSync(e.transcriptPath);
    const sk = stateKey(cfg, store, e.sessionId);
    const known = loadState()[sk];
    const prev = known?.deleted ? null : known;
    // 제목을 붙여 달라는 요청이 있으면 대화가 그대로여도 인덱스를 다시 쓴다 (제목이 같으면 아무것도 커밋하지 않는다).
    if (!e.revive && prev && prev.bytes === st.size && prev.mtimeMs === st.mtimeMs && !cleanTitle(e.title)) results.set(e.sessionId, { status: "unchanged", bytes: st.size, mtimeMs: st.mtimeMs });
    else todo.push({ e, st, sk, prev });
  }
  const finish = () => entries.map((e) => results.get(e.sessionId) ?? { status: "no-transcript" });
  if (!todo.length) return finish();
  await retryChanged(() => backupRemote(cfg, store, todo, results, onProgress));
  return finish();
}

async function backupRemote(cfg, store, todo, results, onProgress) {
  let root, keyId;
  try {
    ({ root, keyId } = await keyContext(cfg, store));
  } catch (err) {
    if (err.code !== "KEY_CHANGED") throw err;
    for (const t of todo) results.set(t.e.sessionId, { status: "key-changed", message: err.message, msg: err.msg, ...(err.params ? { params: err.params } : {}) });
    return;
  }

  // 저장소에서 지운 PC·세션은 올리지 않는다 (위 '삭제 기록')
  const { t: tomb } = await readTomb(cfg, store, root);
  const machineDeleted = async (ts) => {
    await machineDeletedHere(cfg, store, root, ts.map((t) => t.e.sessionId));
    for (const { e, st } of ts) results.set(e.sessionId, { status: "machine-deleted", message: machineDeletedHelp(cfg.machine), msg: { key: "help.machineDeleted", params: { machine: cfg.machine } }, bytes: st.size, mtimeMs: st.mtimeMs });
  };
  if (machineGone(tomb, cfg.machine)) return machineDeleted(todo);
  const live = [];
  for (const t of todo) {
    if (!sessionGone(tomb, cfg.machine, t.e.sessionId)) {
      live.push(t);
      continue;
    }
    if (!t.e.revive) {
      await removeLanded(cfg, store, root, t.sk, t.e.sessionId);
      markSessionGone(t.sk, t.e.sessionId);
      results.set(t.e.sessionId, { status: "deleted", message: sessionDeletedHelp(), msg: { key: "help.sessionDeleted", params: {} }, bytes: t.st.size, mtimeMs: t.st.mtimeMs });
      continue;
    }
    // 일부러 다시 올린다: 저장소에 조각이 없으므로 처음부터 다 올린다. 지운 뒤에 다시 올리다 끊긴 조각(같은 삭제 시각)만 이어서 쓴다.
    const deletedAt = tomb.sessions[cfg.machine][t.e.sessionId];
    t.revive = true;
    t.prev = null;
    updateProgress(t.sk, (p) => {
      if (p.reviveOf !== deletedAt) p.landed = {};
      p.reviveOf = deletedAt;
    });
    live.push(t);
  }
  if (!live.length) return;

  const batons = await mapPool(live, 4, (t) => readBatonNamed(cfg, store, root, t.e.sessionId));
  const items = [];
  for (const [n, t] of live.entries()) {
    const { e, st, sk } = t;
    const found = batons[n];
    const baton = found?.baton ?? null;
    // 다른 PC가 이 세션을 이어받았다면 올리지 않는다. 올리면 그쪽 최신 기록과 섞인다.
    if (baton && baton.holder !== cfg.machine) {
      results.set(e.sessionId, { status: "held-elsewhere", baton, bytes: st.size, mtimeMs: st.mtimeMs });
      continue;
    }
    // 바통이 없으면 이 PC가 가진다. 이 PC가 가진 바통이 0.1 평문으로 남아 있으면 이번에 암호화해 다시 쓴다
    // (평문 자리에는 이름 없는 자리표시만 남는다). 둘 다 조각·인덱스와 같은 커밋으로 보낸다.
    const extra = !baton ? batonOps(cfg, root, e.sessionId).ops : found.plain && cfg.key ? batonOps(cfg, root, e.sessionId, baton.from !== undefined ? { from: baton.from } : {}).ops : [];
    // 크기·시각은 읽기 전에 잰 값(st)을 기록한다. 읽는 사이 더 붙은 내용은 다음 번에 다시 올라간다.
    const buf = fs.readFileSync(e.transcriptPath);
    const text = buf.toString("utf8");
    items.push({
      t,
      machine: cfg.machine,
      sessionId: e.sessionId,
      buf,
      prev: sameRoot(t.prev, root) ? t.prev : null,
      sk,
      extra,
      revive: !!t.revive,
      onProgress: (p) => onProgress?.({ sessionId: e.sessionId, ...p }),
      makeMeta: (old) => ({
        cwd: e.cwd ?? old?.cwd ?? extractCwd(text),
        // 사용자가 붙인 제목(이번 또는 예전) > /rename > Claude Code 의 제목·요약 > 첫 요청 (위 '세션 제목' 참고)
        ...resolveTitle(e.title, old, text, e.sessionId),
        messages: countMessages(text),
        updatedAt: new Date().toISOString(),
        ...(old?.restoredFrom ? { restoredFrom: old.restoredFrom } : {}),
      }),
    });
  }
  if (!items.length) return;

  let rs;
  try {
    rs = await pushSessionsFresh(cfg, store, root, keyId, items);
  } catch (err) {
    // 올리는 사이 다른 PC가 이 PC를 지웠다: 인덱스는 쓰지 않았다. 그 사이 저장소에 닿은 조각·바통을 치운다.
    if (err.code === "MACHINE_DELETED") return machineDeleted(items.map((it) => it.t));
    // 올리는 사이 키가 바뀌었다: 아무것도 커밋하지 않았다 (GitLab 은 바뀌기 전에 커밋한 조각만 예전 위치에 남는다. 인덱스에 없어 아무도 읽지 않는다).
    if (err.code !== "KEY_CHANGED") throw err;
    for (const it of items) results.set(it.sessionId, { status: "key-changed", message: err.message, msg: err.msg, ...(err.params ? { params: err.params } : {}) });
    return;
  }
  updateState((s) => {
    for (const [n, it] of items.entries()) s[it.sk] = { bytes: it.t.st.size, mtimeMs: it.t.st.mtimeMs, hashes: rs[n].hashes, root, fmt: FORMAT };
  });
  for (const [n, it] of items.entries()) {
    const r = rs[n];
    if (it.revive) {
      // 다시 지우면 다시 알리도록 '지운 세션' 알림 표시를 지운다
      fs.rmSync(progressFile(it.sk).replace(/\.json$/, ".gone"), { force: true });
      updateProgress(it.sk, (p) => {
        delete p.reviveOf;
      });
    }
    results.set(it.sessionId, { status: "uploaded", meta: r.meta, written: r.committed ? r.written : 0, committed: r.committed, label: store.label, bytes: it.t.st.size, mtimeMs: it.t.st.mtimeMs, ...(it.revive ? { revived: true } : {}) });
  }
}

// 지운 세션을 이 PC가 모르고 올리던 중이었으면 (폴더·GitLab 은 조각이 바로 저장소에 닿는다), 올려 둔 조각을 치운다.
// 인덱스에 없는 조각이라 아무도 읽지 않지만, 지운 세션의 흔적을 남기지 않으려는 것이다. 실패해도 넘어간다.
// 지워진 뒤에 이 PC가 쓴 바통(이 PC가 가진 것)도 함께 치운다 (지우기는 그 PC가 가진 바통을 지운다. 위 '지우기').
async function removeLanded(cfg, store, root, sk, sessionId) {
  if (store.kind === "github") return; // GitHub 은 조각이 커밋 전 blob 이고, 바통도 확인을 거친 커밋 하나로만 닿는다
  const p = loadProgress(sk);
  const landed = p && p.root === root && p.fmt === FORMAT ? Object.keys(p.landed ?? {}) : [];
  const ops = landed.map((i) => ({ path: encName(cfg, at(root, brRel(cfg.machine, sessionId, Number(i)))), remove: true }));
  try {
    if ((await readBaton(cfg, store, root, sessionId))?.holder === cfg.machine) ops.push(...batonRemoves(root, sessionId).map((path) => ({ path, remove: true })));
    if (ops.length) await store.writeBatch(ops, COMMIT_MESSAGE);
  } catch {
    /* 못 치워도 인덱스에 없어 아무도 읽지 않는다 */
  }
}

// 바통 하나를 지울 때의 파일들 (암호문과 0.1 PC용 자리표시·평문)
const batonRemoves = (root, id) => [`${batonKey(root, id)}.enc`, batonKey(root, id)];

// 이 PC가 저장소에서 지워졌다 (올리기 전에, 또는 올리는 사이에 알았다).
// 모르고 올려 둔 것을 치우고(아래 sweepMachine), 로컬에 적는다 (그 뒤로 훅은 저장소를 읽지 않고 알림만 한다).
// ids: 이번에 올리려던 세션들 (그 바통을 이 PC가 다시 썼을 수 있다)
async function machineDeletedHere(cfg, store, root, ids = []) {
  await sweepMachine(cfg, store, root, cfg.machine, ids).catch(() => {});
  markMachineGone(store, cfg.machine);
}

// 지운 PC 아래(machines/<PC>/)에 남은 것을 모두, 그리고 ids 중 그 PC가 가진 바통을 커밋 하나로 지운다.
// 다른 PC가 이 PC를 지우는 사이 이 PC가 올리던 조각(폴더·GitLab 은 조각이 바로 저장소에 닿는다)이 남아
// 지운 PC가 컴퓨터 목록에 다시 나타나지 않게 한다. 삭제 기록에 그 PC가 있을 때만, 그리고 커밋 직전까지
// 삭제 기록이 그대로일 때만 지운다 (그 사이 다시 연결(join)했으면 새로 올린 것을 지우지 않는다).
async function sweepMachine(cfg, store, root, machine, ids = []) {
  const tomb = await readTomb(cfg, store, root);
  if (!machineGone(tomb.t, machine)) return;
  const files = await store.listAll(at(root, `machines/${machine}`));
  const batons = (await mapPool(ids, 4, async (id) => ((await readBaton(cfg, store, root, id).catch(() => null))?.holder === machine ? id : null))).filter(Boolean);
  if (!files.length && !batons.length) return;
  const guard = fileGuard(store, [{ name: tomb.name, allowed: [tomb.raw] }]);
  const batch = store.batch({ message: COMMIT_MESSAGE, beforeCommit: guard });
  for (const f of files) batch.remove(f, { known: true });
  for (const id of batons) for (const p of batonRemoves(root, id)) batch.remove(p);
  await batch.commit();
}

// 세션 하나만 올린다 (backupMany 의 줄임).
export async function backup(cfg, entry, opts) {
  return (await backupMany(cfg, [entry], opts))[0];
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
// what: "session" (세션 ID) | "machine" (컴퓨터 이름)
function checkName(v, what) {
  if (typeof v !== "string" || !/^[\w.-]+$/.test(v) || v === "." || v === "..") {
    throw what === "session" ? coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: v }) : coded("MACHINE_NAME_INVALID", "err.machineNameInvalidValue", undefined, { value: v });
  }
}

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
  return top.map((s, i) => ({ ...s, holder: batons[i]?.holder ?? machine }));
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
  // 저장소에서 지운 PC는 다시 연결하기 전에는 쓰지 않는다 (이 PC의 대화 기록 파일도 건드리지 않는다).
  const { t: tomb } = await readTomb(cfg, store, root);
  if (machineGone(tomb, cfg.machine)) throw new MachineDeletedError(cfg.machine);
  const index = await readIndex(cfg, store, root, machine);
  const meta = hasOwn(index.sessions, sessionId) ? index.sessions[sessionId] : null;
  if (!meta) throw coded("SESSION_NOT_FOUND", "err.sessionNotFound", { machine, sessionId });
  const parts = await mapPool([...Array(meta.parts).keys()], 6, async (i) => {
    const p = await readChunk(cfg, store, root, machine, { ...meta, sessionId }, i);
    if (!p) throw coded("CHUNK_MISSING", "err.chunkMissing", { index: i });
    return p;
  });
  let raw = Buffer.concat(parts);
  if (meta.chunkFormat === FORMAT) {
    // 새 형식은 인덱스의 bytes 가 올린 원문 크기 그대로다. 인덱스를 쓴 뒤 조각만 더 자랐으면 (폴더·GitLab 에서 다음 백업이
    // 조각을 먼저 쓰고 끊긴 경우) 인덱스 시점까지만 쓴다. 대화 기록은 끝에 붙기만 하므로 그 앞부분은 같다.
    if (raw.length < meta.bytes) throw coded("CHUNK_INCOMPLETE", "err.chunkIncomplete", { machine, sessionId });
    raw = raw.subarray(0, meta.bytes);
  }
  const cwd = path.resolve(targetCwd || meta.cwd || process.cwd());
  const text = rewritePaths(raw.toString("utf8"), meta.cwd, cwd);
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

  // 바통을 이 PC로 가져오고(이제부터 이 PC가 이 세션을 올린다), 이 PC 이름 아래로 바로 올려 둔다. 둘 다 커밋 하나로.
  // 로컬 상태도 맞춰 다음 백업에는 바뀐 조각만 올라가게 한다.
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
  const [{ hashes }] = await retryChanged(() =>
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
    throw e;
  });
  updateState((s) => {
    s[sk] = { bytes: st.size, mtimeMs: st.mtimeMs, hashes, root, fmt: FORMAT };
  });
  if (wasGone) fs.rmSync(progressFile(sk).replace(/\.json$/, ".gone"), { force: true });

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
export async function takeBaton(cfg, sessionId) {
  checkName(sessionId, "session");
  const { store, root } = await open(cfg);
  if (machineGone((await readTomb(cfg, store, root)).t, cfg.machine)) throw new MachineDeletedError(cfg.machine);
  const prev = await readBaton(cfg, store, root, sessionId);
  // 다음 턴에 이 PC의 기록 전체를 다시 올리도록 로컬 상태를 지운다.
  updateState((s) => {
    delete s[stateKey(cfg, store, sessionId)];
  });
  return setBaton(cfg, store, root, sessionId, { from: prev?.holder ?? null });
}

// ---------- 지우기 ----------
//
// 저장소에서 세션 하나, 또는 PC 하나의 기록을 모두 지운다 (`tensei delete`, 대시보드). 모델이 부르는 MCP 도구로는 두지 않는다.
// - 대화 기록 파일(~/.claude/projects)은 어느 PC에서도 건드리지 않는다. 저장소의 백업만 지운다.
// - GitHub·GitLab 은 커밋 하나로 지운다 (폴더는 한 번에). Git 이력에는 지운 파일이 (암호화된 채로) 남는다. 이력은 고쳐 쓰지 않는다.
// - 삭제 기록(deleted.json)에 적어, 그 PC의 자동 백업이 몰래 되살리지 않게 한다 (위 '삭제 기록').
// - 이 PC의 것을 지울 때는 업로드 잠금을 잡는다 (키 교체와 같이). 올리는 중인 업로드가 끝나기를 기다렸다가 지우므로
//   반쯤 올라간 세션이 남지 않는다. 다른 PC가 그 사이 올리면, 그쪽이 커밋 직전에 인덱스·삭제 기록이 바뀐 것을 알아보고 다시 한다.
// - 지우는 쪽도 읽은 인덱스·삭제 기록이 커밋 직전까지 그대로인지 확인하고, 아니면 처음부터 다시 한다 (세 번까지).


// 이 PC의 것을 지울 때만 업로드 잠금을 잡는다 (다른 PC의 기록은 이 PC의 업로드와 겹치지 않는다).
function deleting(cfg, machine, fn) {
  const run = () => retryChanged(fn);
  return machine === cfg.machine ? withLock(WORKER_LOCK, () => withLock(INDEX_LOCK, run), { wait: 10 * 60 * 1000, busyKey: "err.deleteBusy", busyCode: "DELETE_BUSY" }) : run();
}

// 세션 하나를 지운다: 그 PC 아래의 조각(형식·이름 상관없이 그 세션 폴더 전체), 인덱스 항목(제목 포함), 바통(암호문과 0.1 PC용 자리표시).
// 바통은 그 PC가 가졌거나 가진 PC가 저장소에 없을 때만 지운다 (다른 PC가 이어가는 중이면 그대로 둔다. 지운 바통은 아무도 막지 않는다).
// 반환: { machine, sessionId, title, files, batonRemoved, thisMachine }
export async function deleteSession(cfg, { machine, sessionId }) {
  checkName(machine, "machine");
  checkName(sessionId, "session");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  const r = await deleting(cfg, machine, async () => {
    const { root, keyId } = await keyContext(cfg, store);
    const idx = await readIndexFile(cfg, store, root, machine);
    const meta = hasOwn(idx.index.sessions, sessionId) ? idx.index.sessions[sessionId] : null;
    if (!meta) throw coded("SESSION_NOT_FOUND", "err.sessionNotInStore", { machine, sessionId });
    const tomb = await readTomb(cfg, store, root);
    const files = await store.listAll(at(root, `machines/${machine}/sessions/${sessionId}`));
    const holder = (await readBaton(cfg, store, root, sessionId))?.holder ?? null;
    const machines = holder && holder !== machine ? await store.list(at(root, "machines")) : [];
    const batonRemoved = !holder || holder === machine || !machines.includes(holder);

    delete idx.index.sessions[sessionId];
    (tomb.t.sessions[machine] ??= {})[sessionId] = new Date().toISOString();
    const sealed = sealFile(cfg, Buffer.from(JSON.stringify(idx.index)));
    const tombW = tombOp(cfg, root, tomb.t);
    const guard = fileGuard(store, [
      { name: idx.name, allowed: [idx.raw, sealed] },
      { name: tomb.name, allowed: [tomb.raw, tombW.buf] },
    ]);
    const batch = store.batch({
      message: COMMIT_MESSAGE,
      beforeCommit: async () => {
        await assertSameKey(store, root, keyId);
        await guard();
      },
    });
    for (const f of files) batch.remove(f, { known: true });
    if (batonRemoved) for (const p of batonRemoves(root, sessionId)) batch.remove(p);
    await batch.put(tombW.path, tombW.buf, "deleted");
    await batch.put(idx.name, sealed, "index");
    await batch.commit();
    return { machine, sessionId, title: meta.title ?? NO_TITLE, files: files.length, batonRemoved };
  });
  // 이 PC의 세션이면 이 PC의 올리기 상태도 치운다 (진행 상황, 대기열, 알림 표시). 대화 기록 파일은 그대로 둔다.
  const thisMachine = machine === cfg.machine;
  if (thisMachine) markSessionGone(stateKey(cfg, store, sessionId), sessionId, { fromHere: true });
  return { ...r, thisMachine };
}

// PC 하나의 기록을 모두 지운다: machines/<PC>/ 아래 전부와, 그 PC가 가진 바통 모두. 저장소에 없는 이름이면 거부한다.
// 이 PC 자신도 지울 수 있다 (그 뒤로는 다시 연결하기 전까지 아무것도 올리지 않는다).
// 반환: { machine, files, batons, sessions, thisMachine }
export async function deleteMachine(cfg, { machine }) {
  checkName(machine, "machine");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  const r = await deleting(cfg, machine, async () => {
    const { root, keyId } = await keyContext(cfg, store);
    const names = await store.list(at(root, "machines"));
    if (!names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names });
    const files = await store.listAll(at(root, `machines/${machine}`));
    // 인덱스는 다른 키로 올라가 읽지 못할 수도 있다. 그래도 지운다 (세션 수만 모른다). 그대로인지는 저장소의 바이트로 견준다.
    const idxName = encName(cfg, indexKey(root, machine));
    const idxRaw = await store.read(idxName);
    let sessions = null;
    try {
      sessions = Object.keys((await readIndex(cfg, store, root, machine)).sessions).length;
    } catch {
      /* 읽지 못하는 인덱스 */
    }
    // 그 PC가 가진 바통: 바통을 모두 읽어 본다 (바통만 가져간(take) 세션은 그 PC의 인덱스에 없을 수 있다)
    const ids = new Set();
    for (const f of await store.listAll(at(root, "batons"))) {
      const m = f.slice(at(root, "batons/").length).match(/^(.+)\.json(\.enc)?$/);
      if (m && isName(m[1])) ids.add(m[1]);
    }
    const held = (
      await mapPool([...ids], 6, async (id) => ((await readBaton(cfg, store, root, id).catch(() => null))?.holder === machine ? id : null))
    ).filter(Boolean);

    const tomb = await readTomb(cfg, store, root);
    tomb.t.machines[machine] = new Date().toISOString();
    const tombW = tombOp(cfg, root, tomb.t);
    const guard = fileGuard(store, [
      { name: idxName, allowed: [idxRaw, null] },
      { name: tomb.name, allowed: [tomb.raw, tombW.buf] },
    ]);
    const batch = store.batch({
      message: COMMIT_MESSAGE,
      beforeCommit: async () => {
        await assertSameKey(store, root, keyId);
        await guard();
      },
    });
    for (const f of files) batch.remove(f, { known: true });
    for (const id of held) for (const p of batonRemoves(root, id)) batch.remove(p);
    await batch.put(tombW.path, tombW.buf, "deleted");
    await batch.commit();
    return { machine, files: files.length, batons: held.length, sessions };
  });
  const thisMachine = machine === cfg.machine;
  if (thisMachine) markMachineGone(store, machine, { fromHere: true });
  return { ...r, thisMachine };
}

// `tensei delete session <질의>` 가 고를 세션들. 세션 ID 가 꼭 맞으면 그것만, 아니면 세션 ID 앞부분이나 제목 앞부분(대소문자 무시)이 맞는 것.
// machine 을 주면 그 PC에서만 찾는다. 반환: [{ machine, sessionId, title, messages, updatedAt }]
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
      if (isName(id)) all.push({ machine: m, sessionId: id, title: s?.title ?? NO_TITLE, messages: s?.messages ?? null, updatedAt: s?.updatedAt ?? null });
    }
  });
  const exact = all.filter((s) => s.sessionId === q);
  if (exact.length) return exact;
  const lq = q.toLowerCase();
  return all.filter((s) => s.sessionId.startsWith(q) || String(s.title).toLowerCase().startsWith(lq));
}

// ---------- 연결 코드 ----------
//
// 다른 PC를 연결할 때 옮기는 한 줄짜리 비밀 값. 저장소 종류·이름·주소와 암호화 키가 들어 있다.
// 명령 인자로 넘기지 않는다 (셸 기록·프로세스 목록에 남는다). `tensei join` 이 숨김 입력이나 stdin 으로 받는다.
//   tensei-secret:v1:<base64url(JSON)>

const CODE_PREFIX = "tensei-secret:v1:";

export function connectCode(cfg = loadConfig()) {
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const body = { backend: cfg.backend, ...(cfg.repo ? { repo: cfg.repo } : {}), ...(cfg.host ? { host: cfg.host } : {}), ...(cfg.key ? { key: cfg.key } : {}) };
  return CODE_PREFIX + Buffer.from(JSON.stringify(body)).toString("base64url");
}

export function parseConnectCode(text) {
  // 터미널에서 줄바꿈되어 복사됐을 수 있으니 공백을 모두 빼고 찾는다.
  const m = String(text ?? "").replace(/\s+/g, "").match(/tensei-secret:v1:([A-Za-z0-9_-]+)/);
  if (!m) throw coded("CONNECT_CODE_INVALID", "err.connectCodeInvalid");
  let o;
  try {
    o = JSON.parse(Buffer.from(m[1], "base64url").toString("utf8"));
  } catch {
    throw coded("CONNECT_CODE_TRUNCATED", "err.connectCodeTruncated");
  }
  if (!["github", "gitlab", "folder"].includes(o?.backend)) throw coded("CONNECT_CODE_INVALID", "err.connectCodeInvalid");
  for (const f of ["repo", "host", "key"]) if (o[f] !== undefined && typeof o[f] !== "string") throw coded("CONNECT_CODE_INVALID", "err.connectCodeInvalid");
  // GitLab 서버 주소는 호스트 이름만 받는다 (토큰이 엉뚱한 서버로 가지 않게).
  return { backend: o.backend, repo: o.repo, host: checkHost(o.host?.trim()), key: o.key };
}

// 다른 PC에서 실행할 명령. 키는 들어 있지 않다 (실행하면 연결 코드를 묻는다).
export function joinCommand(cfg = loadConfig()) {
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  return tx("cmd.join") + (cfg.backend === "folder" ? tx("cmd.joinStore") : "");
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
  if (!machine || !/^[\w.-]+$/.test(machine)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalid");
  if (!["github", "gitlab", "folder"].includes(backend)) throw coded("BACKEND_INVALID", "err.backendInvalid");
  if (backend === "folder" && !opts.store) throw coded("FOLDER_REQUIRED", "err.folderRequired");
  if (backend !== "folder" && opts.encrypt === false) throw coded("ENCRYPTION_REQUIRED", "err.encryptionRequired");
  const passedKey = (link ? link.key : opts.key)?.trim() || null;
  // 연결 코드에 키가 없으면 암호화 없이 쓰는 폴더다. 그 밖의 연결에는 키가 꼭 있어야 한다.
  if (join && !passedKey && !(link && backend === "folder")) throw coded("CONNECT_CODE_REQUIRED", "err.connectRequired", { machines: [] });
  const host = checkHost((link ? link.host : opts.host)?.trim() || undefined);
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
    if (!key) throw coded("CONNECT_CODE_REQUIRED", who ? "err.connectRequiredEncryptedBy" : "err.connectRequiredEncrypted", { machines: others }, { who });
    if (!proofOk(marker, key)) throw coded("KEY_MISMATCH", "err.keyMismatch");
  } else if (all.length) {
    // 0.1 에서 쓰던 저장소: 다른 PC의 기록을 읽어 키를 확인한다.
    plain = await checkLegacyKey({ backend, repo, host, store, key }, s, all, who);
  }

  // 비어 있는 저장소에서만 새 키를 만든다. 암호화는 기본으로 켠다.
  let createdKey = false;
  // 연결 코드나 --key 로 키를 받았는데 폴더에 평문 기록만 있으면 멈춘다. 받은 키를 버리고 평문으로 쓰면
  // (누군가 표식을 지우고 평문 인덱스를 넣어 둔 경우) 이 PC의 대화가 모두 암호화 없이 올라간다.
  if (plain && passedKey) throw coded("PLAIN_WITH_KEY", "err.plainWithKey");
  if (plain) key = null; // 암호화 없이 쓰는 폴더에 섞어 쓰지 않는다. 켜려면 `tensei rekey`.
  else if (!key && opts.encrypt !== false) {
    key = newKey();
    createdKey = true;
  }
  // 키 표식이 없으면 만든다 (새 저장소, 또는 0.1 에서 쓰던 저장소). 위에서 키를 확인한 뒤라 안전하다.
  if (key && !marker) await writeMarker(s, key, newKeyId(), "");
  // 저장소에서 지운 PC 이름으로 다시 연결하면 (사용자가 직접 고른 이름이다) 삭제 기록에서 그 PC를 빼고 다시 쓴다.
  // 그 PC가 예전에 올린 기록(조각 해시)은 저장소에 없으니, 다음 백업은 처음부터 다 올린다.
  let rejoined = false;
  if (made === "exists") {
    const sroot = marker?.root ?? "";
    const scfg = { backend, key };
    const tomb = await readTomb(scfg, s, sroot);
    if (machineGone(tomb.t, machine)) {
      delete tomb.t.machines[machine];
      const w = tombOp(scfg, sroot, tomb.t);
      await s.writeBatch([w], COMMIT_MESSAGE);
      rejoined = true;
    }
  }
  const cfg = saveConfig({ machine, backend, store, repo, host }, key);
  if (key) {
    updateState((st) => {
      delete st[keyOkKey(s)];
    });
  }
  clearMachineGone(s, machine, { resetUploads: rejoined });
  return { machine: cfg.machine, backend, label: s.label, created: made === "created", encrypted: !!key, createdKey, plainStore: plain, otherMachines: others, ...(rejoined ? { rejoined: true } : {}) };
}

// 표식이 없는(0.1 에서 만든) 저장소에서 키를 확인한다. 키 없이 넘어가면 새 키가 만들어져 서로의 기록을 읽지 못하게 된다.
// 반환: 암호화 없이 쓰는 폴더면 true.
async function checkLegacyKey(cfg, store, machines, who) {
  for (const m of machines) {
    const enc = await store.read(`${indexRel(m)}.enc`);
    if (enc) {
      if (!cfg.key) throw coded("CONNECT_CODE_REQUIRED", "err.connectRequiredEncryptedBy", { machines: [who || m] }, { who: who || m });
      try {
        decrypt(enc, cfg.key);
      } catch {
        throw coded("KEY_MISMATCH", "err.keyMismatch");
      }
      return false;
    }
    if (await store.read(indexRel(m))) {
      if (isRemote(cfg)) throw coded("REMOTE_PLAINTEXT", "err.remotePlaintext", { machine: m });
      return true;
    }
  }
  if (isRemote(cfg) && !cfg.key && who) throw coded("CONNECT_CODE_REQUIRED", "err.connectRequiredBy", { machines: [who] }, { who });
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
// 예전 위치의 파일: root "" 면 machines/ 와 batons/ 아래, 그리고 맨 위의 삭제 기록. 아니면 k/<예전 키 ID>/ 아래 전체.
const oldFilesOf = async (store, root) => {
  if (root) return store.listAll(root);
  const tombs = await Promise.all([TOMB_REL, `${TOMB_REL}.enc`].map(async (p) => ((await store.read(p)) ? p : null)));
  return [...(await store.listAll("machines")), ...(await store.listAll("batons")), ...tombs.filter(Boolean)];
};

// 이 PC의 업로드 잠금을 잡고 한다. 백그라운드 업로드가 돌고 있으면 끝나기를 기다린다 (최대 10분).
// 그러지 않으면 먼저 시작한 업로드가 예전 키로, 막 비운 예전 위치에 새 대화를 올릴 수 있다.
// 키를 바꾸는 동안 훅이 띄운 업로드는 잠금을 기다렸다가, 끝난 뒤 새 키로 올린다.
export async function rekey(cfg, { onProgress = () => {} } = {}) {
  if (process.env.TENSEI_KEY) throw coded("REKEY_ENV_KEY", "err.rekeyEnvKey");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  if (lockHolder(WORKER_LOCK)) onProgress({ phase: "wait-upload" });
  return withLock(WORKER_LOCK, () => rekeyLocked(cfg, { onProgress }), {
    wait: 10 * 60 * 1000,
    busyCode: "REKEY_BUSY",
    busyKey: "err.rekeyBusy",
  });
}

async function rekeyLocked(cfg, { onProgress }) {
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
  let copied = 0;
  // 새 위치에 쓰는 것은 모두 묶음 하나로: GitHub 은 blob 을 만들어 가다가 마지막에 커밋 하나,
  // GitLab 은 4MB 쯤마다 커밋 하나, 폴더는 바로 쓴다. 파일 내용을 메모리에 모두 들고 있지 않는다.
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    onLanded: () => {
      copied++;
      if (copied % 10 === 0) onProgress({ phase: "copy", done: copied });
    },
  });
  // 조각은 형식 그대로 옮긴다 (압축된 조각은 압축된 채로 새 키로 다시 암호화).
  const put = async (r, buf) => {
    const p = encName(ncfg, at(newRoot, r));
    staged.push(p);
    await batch.put(p, encrypt(buf, newK));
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
        checkName(s.sessionId, "session");
        const relOf = (i) => (s.chunkFormat === FORMAT ? brRel : partRel)(m, s.sessionId, i);
        for (let i = 0; i < s.parts; i++) {
          const p = await getFileNamed(cfg, store, at(oldRoot, relOf(i)));
          if (!p) {
            missing.push(at(oldRoot, relOf(i)));
            continue;
          }
          sources.add(p.name);
          await put(relOf(i), p.buf);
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
    // 삭제 기록도 옮긴다 (지운 세션·PC가 키를 바꾼 뒤에 되살아나지 않게). 못 읽으면 전체 중단.
    const tomb = await getFileNamed(cfg, store, at(oldRoot, TOMB_REL));
    if (tomb) {
      sources.add(tomb.name);
      await put(TOMB_REL, Buffer.from(JSON.stringify(cleanTomb(JSON.parse(tomb.buf.toString("utf8"))))));
    }
    await batch.commit();
    onProgress({ phase: "copy", done: copied });
    for (const m of machines) await readIndex(ncfg, store, newRoot, m);
  } catch (e) {
    // 표식은 아직 그대로다. 새 위치에 써 둔 것만 치운다 (실패해도 아무도 읽지 않는 파일이라 괜찮다).
    // GitHub 은 커밋 전이면 저장소에 아무것도 바뀌지 않았다. 있는 것만 지운다.
    await batch.flush().catch(() => {});
    await store.writeBatch(staged.map((p) => ({ path: p, remove: true })), COMMIT_MESSAGE).catch(() => {});
    fs.rmSync(KEY_PENDING_PATH, { force: true });
    throw coded("REKEY_FAILED", "err.rekeyFailed", { cause: e.message, causeCode: e.code ?? null, causeParams: e.params ?? null });
  }

  await writeMarker(store, newK, keyId, newRoot);
  promotePendingKey(newK);
  updateState((s) => {
    s[keyOkKey(store)] = `${keyId}:${localFingerprint(newK)}`;
  });

  // 예전 위치 비우기. 목록을 다시 읽어, 옮기는 동안 늦게 올라온 파일도 함께 지운다.
  onProgress({ phase: "cleanup" });
  let old = [], leftover = [];
  try {
    old = await oldFilesOf(store, oldRoot);
    await store.writeBatch(old.map((p) => ({ path: p, remove: true, known: true })), COMMIT_MESSAGE);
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
