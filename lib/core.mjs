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
//   <root>/renamed.json(.enc)                                 ← 이름을 바꾼 PC 기록 (그 PC가 다음 실행 때 새 이름으로 바꾼다. 아래 'PC 이름 바꾸기')
//   <root>/machines/<machine>/settings.json(.enc)             ← 그 PC의 자동 백업 간격 (아래 'PC마다의 백업 설정')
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
import { openStore, checkHost, isDefaultGitlabHost } from "./stores.mjs";
import { HOME, QUEUE_DIR, WORKER_LOCK, isStoreName, lockHolder, log, readJson, sleep, writeJson, withLock } from "./local.mjs";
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
    // 이 PC의 간격을 마지막으로 정한 때 (ISO). 이 PC에서 직접 바꾼 때, 또는 저장소의 이 PC 설정을 받아 쓴 때 (그 설정의 시각).
    // 저장소의 이 PC 설정과 견줘 더 새로운 쪽을 따른다 (아래 'PC마다의 백업 설정'). 한 번도 정하지 않았으면 null.
    intervalAt: validInterval(file.interval) && isStamp(file.intervalAt) ? file.intervalAt : null,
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

// config.json 의 interval 만 바꾼다 (다른 설정은 그대로). 정한 때(intervalAt)도 함께 적는다.
// at: 저장소의 이 PC 설정을 받아 쓸 때 그 설정의 시각. 없으면 이 PC에서 직접 바꾼 것으로 보고 지금 시각을 적되,
//   늘 지난번 시각보다 뒤로 둔다 (시계가 늦은 PC라도, 받아 쓴 설정 뒤에 직접 바꾼 것이 더 새로운 것이 되게).
// 저장소에 적는 것은 부른 쪽이 한다 (uploader.setIntervalMinutes → syncSettings).
export function saveInterval(v, at) {
  const interval = parseInterval(v);
  const file = readJson(CONFIG_PATH, {}) ?? {};
  if (!file.backend && !file.store) throw coded("NOT_CONFIGURED", "err.notConfiguredInit");
  const intervalAt = isStamp(at) ? at : nextStamp(isStamp(file.intervalAt) ? file.intervalAt : null);
  fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...file, interval, intervalAt }, null, 2));
  return interval;
}

// 설정을 정한 시각. toISOString 형식만 받는다 (문자열 그대로 견주므로 형식이 같아야 순서가 맞다).
export const isStamp = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && !Number.isNaN(Date.parse(v));
// 지금 시각. 다만 prev 보다는 늘 뒤 (그 사이 시계가 뒤로 갔거나 다른 PC의 시계가 앞서 있어도 순서가 뒤집히지 않게).
const nextStamp = (prev) => new Date(Math.max(Date.now(), prev ? Date.parse(prev) + 1 : 0)).toISOString();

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
  if (!isStoreName(machine)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalid");
  fs.mkdirSync(HOME, { recursive: true });
  // 저장소를 다시 설정해도 자동 백업 간격과 메시지 언어는 그대로 둔다.
  const prev = readJson(CONFIG_PATH, {}) ?? {};
  const kept = prev.interval;
  const keptAt = validInterval(kept) && isStamp(prev.intervalAt) ? prev.intervalAt : null;
  const lang = normalizeLang(prev.lang);
  const cfg = { machine, backend, ...(store ? { store: path.resolve(store) } : {}), ...(repo ? { repo } : {}), ...(host ? { host } : {}), ...(validInterval(kept) ? { interval: kept } : {}), ...(keptAt ? { intervalAt: keptAt } : {}), ...(lang ? { lang } : {}) };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2));
  if (key) {
    // 다른 키로 바꾸면 (저장소 바꾸기, 다른 키로 연결) 예전 키를 덮어쓰지 않고 옆으로 치운다 (지우지 않는다).
    // 예전 저장소의 기록을 다시 읽어야 할 때 쓸 수 있게 남긴다.
    const old = readSecret(KEY_PATH);
    if (old && old !== key) fs.renameSync(KEY_PATH, `${KEY_PATH}.unused-${Date.now()}`);
    writeSecret(KEY_PATH, key);
  }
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
  let turns = [];
  for (let span = 1; span <= Math.min(4, parts); span++) {
    const from = parts - span;
    const p = await readChunk(cfg, store, root, machine, { ...meta, sessionId }, from);
    if (!p) throw coded("CHUNK_MISSING", "err.chunkMissing", { index: from });
    got.set(from, p);
    let raw = Buffer.concat([...Array(span).keys()].map((k) => got.get(from + k)));
    // 새 형식은 인덱스의 bytes 가 올린 원문 크기다. 인덱스 뒤에 조각만 더 자랐으면 인덱스 시점까지만 쓴다 (restore 와 같다).
    if (meta.chunkFormat === FORMAT && typeof meta.bytes === "number") raw = raw.subarray(0, Math.max(0, meta.bytes - from * CHUNK));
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

// ---------- PC의 운영체제·홈 폴더 ----------
// <root>/machines/<PC>/index.json(.enc) 의 device: { platform, home }. 업로드가 인덱스를 쓸 때 함께 적는다 (없거나 바뀌었을 때만 고친다).
export const thisDevice = () => ({ platform: process.platform, home: os.homedir() });
const sameDevice = (a, b) => !!a && a.platform === b.platform && a.home === b.home;
// 저장소에서 읽은 device 를 확인한다. 예전 PC(기록 없음)나 형식이 틀린 값은 null.
export function cleanDevice(d) {
  const str = (v) => (typeof v === "string" && v && v.length <= 4096 ? v : null);
  return { platform: str(d?.platform), home: str(d?.home) };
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
  if (!cfg.key) return pickBaton(cfg, null, await store.read(k));
  const [encBuf, plainBuf] = await Promise.all([store.read(`${k}.enc`), root ? null : store.read(k)]);
  return pickBaton(cfg, encBuf, plainBuf);
}

// 저장소에서 읽은 그대로의 바통 파일(암호문 encBuf, 평문 자리 plainBuf)에서 따를 바통을 고른다. 반환은 readBatonNamed 와 같다.
// 키가 없으면 평문 자리만, 키가 있으면 암호문과 (root "" 일 때) 0.1 PC의 평문 바통을 견준다.
function pickBaton(cfg, encBuf, plainBuf) {
  if (!cfg.key) {
    const baton = plainBuf && parseBaton(plainBuf);
    return baton && !isStub(baton) ? { baton, plain: false } : null;
  }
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
  return { baton, ops: batonWrites(cfg, root, id, baton) };
}

// 바통 하나(baton 그대로)를 쓰는 파일들.
// 암호화하는 저장소의 root "" 에서는 0.1 PC용 평문 자리표시를 함께 쓴다. 자리표시에는 컴퓨터 이름이 없다.
function batonWrites(cfg, root, id, baton) {
  const json = (o) => Buffer.from(JSON.stringify(o, null, 2));
  const k = batonKey(root, id);
  return cfg.key && !root
    ? [
        { path: `${k}.enc`, buf: encrypt(json(baton), cfg.key) },
        { path: k, buf: json({ sessionId: id, holder: STUB_HOLDER, at: baton.at, stub: true }) },
      ]
    : [{ path: encName(cfg, k), buf: sealFile(cfg, json(baton)) }];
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

// 저장소에서 읽은 삭제 기록을 정리한다. 이름은 isName 으로 거르고(__proto__ 등 막음), 맵은 프로토타입 없는 객체로 만든다
// (암호화하지 않는 폴더에서는 동기화 폴더를 보는 누구나 이 파일을 바꿀 수 있다. Object.prototype 을 건드리지 못하게 두 겹으로 막는다).
export function cleanTomb(o) {
  const t = { v: 1, sessions: Object.create(null), machines: Object.create(null) };
  for (const [m, ids] of Object.entries(o?.sessions ?? {})) {
    if (!isName(m) || !ids || typeof ids !== "object") continue;
    for (const [id, when] of Object.entries(ids)) if (isName(id) && typeof when === "string") (t.sessions[m] ??= Object.create(null))[id] = when;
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

// ---------- 이름을 바꾼 PC ----------
//
// <root>/renamed.json(.enc): { v: 1, machines: { <예전 이름>: { to: <새 이름>, at: <바꾼 시각> } } }
// 대시보드에서 PC 이름을 바꾸면(아래 'PC 이름 바꾸기') 여기에 적는다. 그 PC는 다음 실행 때(업로드 프로세스, 훅, `tensei status`, 대시보드)
// 이 기록을 보고 자기 컴퓨터 이름(config.json 의 machine)을 새 이름으로 바꾼 뒤 새 이름 아래로 올린다 (followRenameIn).
// 예전 이름으로는 다시 올리지 않는다: 올리기는 커밋 직전까지 이 기록을 확인하고, 바뀌었으면 MACHINE_RENAMED 로 멈춘 뒤 새 이름으로 다시 한다.
// 기록은 지우지 않는다 (그 PC가 오래 꺼져 있다 켜져도 알아보게). 그래서 예전 이름은 다른 PC의 새 이름으로 쓸 수 없다
//   (같은 PC를 원래 이름으로 되돌리는 것은 된다). 그 이름으로 직접 다시 연결하면(`tensei join --machine <예전 이름>`) 기록에서 뺀다.
// 잇달아 바꾸면(A→B, 다시 B→C) 모두 마지막 이름을 가리키게 고친다 (A→C, B→C). 되돌리면(B→A) A 항목은 빠진다.
// 삭제 기록과 같이 암호화하므로 PC 이름이 평문으로 남지 않는다. 키를 바꾸면(rekey) 함께 옮긴다.

const RENAMES_REL = "renamed.json";

// 저장소에서 읽은 이름 기록을 정리한다 (cleanTomb 과 같은 까닭으로 이름을 거르고 프로토타입 없는 객체로).
export function cleanRenames(o) {
  const r = { v: 1, machines: Object.create(null) };
  for (const [m, e] of Object.entries(o?.machines ?? {})) {
    if (isName(m) && e && typeof e === "object" && isName(e.to) && e.to !== m && typeof e.at === "string") r.machines[m] = { to: e.to, at: e.at };
  }
  return r;
}

// 반환: { r, name, raw } (raw 는 저장소의 그대로, 없으면 null)
async function readRenames(cfg, store, root) {
  const f = await getFileNamed(cfg, store, at(root, RENAMES_REL));
  let o = null;
  if (f) {
    try {
      o = JSON.parse(f.buf.toString("utf8"));
    } catch {
      throw coded("RENAMES_UNREADABLE", "err.renamesUnreadable", undefined, { file: RENAMES_REL });
    }
  }
  return { r: cleanRenames(o), name: f?.name ?? encName(cfg, at(root, RENAMES_REL)), raw: f?.raw ?? null };
}

// 이 이름이 바뀌었으면 마지막 이름, 아니면 null. 기록이 고리를 이루면(정상이면 생기지 않는다) null.
function renamedTo(r, m) {
  const seen = new Set([m]);
  let cur = m;
  while (hasOwn(r.machines, cur)) {
    cur = r.machines[cur].to;
    if (seen.has(cur)) return null;
    seen.add(cur);
  }
  return cur === m ? null : cur;
}

function renamesOp(cfg, root, r) {
  return { path: encName(cfg, at(root, RENAMES_REL)), buf: sealFile(cfg, Buffer.from(JSON.stringify(r))) };
}

// 올리는 사이(또는 올리기 전에) 이 PC의 이름이 저장소에서 바뀐 것을 알았다. 부른 쪽이 새 이름을 받아 쓰고 다시 한다.
export class MachineRenamedError extends Error {
  constructor(machine, to) {
    super();
    withMsg(this, "help.machineRenamed", { machine, to });
    this.code = "MACHINE_RENAMED";
    this.params = { machine, to };
  }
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

// ---------- 이름이 바뀐 PC가 새 이름을 받아 쓰기 ----------

// 저장소에 이 PC(cfg.machine)의 이름을 바꾼 기록이 있으면 받아 쓴다 (위 '이름을 바꾼 PC'). 반환: { from, to } 또는 null
//   1. 예전 이름 아래에 남은 파일을 치운다: 이름을 바꾸는 사이 이 PC가 올리던 조각(폴더·GitLab 은 조각이 바로 저장소에 닿는다).
//      이름 기록이 커밋 직전까지 그대로일 때만 (그 사이 그 이름으로 다시 연결했으면 지우지 않는다). 실패해도 넘어간다.
//   2. 이 PC의 설정과 로컬 상태를 새 이름으로 (adoptRenameLocal). cfg.machine 도 바꿔, 부른 쪽의 나머지 일도 새 이름으로 한다.
async function followRenameIn(cfg, store, root) {
  const ren = await readRenames(cfg, store, root);
  const to = renamedTo(ren.r, cfg.machine);
  if (!to) return null;
  const from = cfg.machine;
  await sweepRenamed(store, root, from, ren).catch(() => {});
  adoptRenameLocal(cfg, store, from, to);
  try {
    log(tx("log.machineRenamed", { from, to }));
  } catch {
    /* 기록을 못 해도 넘어간다 */
  }
  return { from, to };
}

// 대시보드·CLI 가 쓰는 줄임 (저장소를 열어 followRenameIn). 설정 전이거나 키가 바뀌었으면 아무것도 하지 않는다.
export async function followRename(cfg) {
  if (!cfg.backend) return null;
  const store = openStore(cfg);
  const { root } = await keyContext(cfg, store);
  return followRenameIn(cfg, store, root);
}

async function sweepRenamed(store, root, from, ren) {
  const files = await store.listAll(at(root, `machines/${from}`));
  if (!files.length) return;
  const guard = fileGuard(store, [{ name: ren.name, allowed: [ren.raw] }]);
  const batch = store.batch({ message: COMMIT_MESSAGE, beforeCommit: guard });
  for (const f of files) batch.remove(f, { known: true });
  await batch.commit();
}

// 이 PC의 이름이 from → to 로 바뀌었다. 이 PC의 설정과 로컬 상태를 새 이름으로 옮긴다.
//   - config.json 의 machine: 그 파일이 같은 저장소를 쓰고 이름이 from 일 때만 바꾼다.
//     TENSEI_MACHINE 로 이름을 정한 경우는 파일을 바꿔도 소용없어 그대로 두고, 이 실행에서만 새 이름을 쓴다.
//   - state.json 의 세션 기록(다 올린 조각 해시, 지운 세션 표시): 조각은 내용 그대로 옮겨졌으므로 새 이름의 키로 옮긴다 (다음 백업은 바뀐 조각만).
//   - 진행 상황(uploads/)과 알림 표시는 버린다. 예전 이름 아래에 '올려 둔 조각'은 새 자리에 없을 수 있다 (다음에 그 조각부터 다시 올린다).
function adoptRenameLocal(cfg, store, from, to) {
  const file = readJson(CONFIG_PATH, null);
  if (file && !process.env.TENSEI_MACHINE && (file.machine || os.hostname()) === from) {
    let same = false;
    try {
      const fc = loadConfig();
      const fs2 = fc.backend ? openStore(fc) : null;
      same = !!fs2 && fs2.kind === store.kind && fs2.label === store.label;
    } catch {
      /* 설정을 읽지 못하면 바꾸지 않는다 */
    }
    if (same) fs.writeFileSync(CONFIG_PATH, JSON.stringify({ ...file, machine: to }, null, 2));
  }
  const prefix = `${store.kind}:${store.label}:${from}:`;
  const keys = Object.keys(loadState()).filter((k) => k.startsWith(prefix));
  updateState((s) => {
    for (const k of keys) {
      const nk = `${store.kind}:${store.label}:${to}:${k.slice(prefix.length)}`;
      if (s[k] && !s[nk]) s[nk] = s[k];
      delete s[k];
    }
  });
  for (const k of keys) forgetLocalFiles(k);
  cfg.machine = to;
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
  // 이 PC의 이름이 바뀌었으면 MACHINE_RENAMED (예전 이름 아래로 더 쓰지 않는다. 부른 쪽이 새 이름을 받아 쓰고 다시 한다).
  const stillThere = async () => {
    const { t } = await readTomb(cfg, store, root);
    if (machineGone(t, machine)) throw new MachineDeletedError(machine);
    if (items.some((it) => !it.revive && sessionGone(t, machine, it.sessionId))) throw new StoreChangedError();
    const to = renamedTo((await readRenames(cfg, store, root)).r, machine);
    if (to) throw new MachineRenamedError(machine, to);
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
    // 이름 기록도 읽어 둔다. 그 사이 이 PC의 이름이 바뀌었으면 예전 이름 아래 인덱스를 쓰지 않는다.
    // (인덱스가 아직 없던 PC의 첫 업로드는 인덱스 확인만으로는 이름 바꾸기를 알아보지 못하므로 이 파일도 커밋 직전까지 확인한다.)
    const ren = await readRenames(cfg, store, root);
    const renamed = renamedTo(ren.r, machine);
    if (renamed) throw new MachineRenamedError(machine, renamed);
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
    // 이 PC의 운영체제와 홈 폴더 (대시보드가 다른 PC를 부르고 경로를 제안할 때 쓴다). 인덱스에 함께 적으므로 다른 기록처럼 암호화된다.
    // 따로 커밋하지 않는다: 어차피 인덱스를 쓰는 커밋(changed)에만 실어 보낸다. 예전 플러그인은 index.sessions 만 읽으므로 모르는 칸은 무시된다.
    if (changed && machine === cfg.machine) {
      const dev = thisDevice();
      if (!sameDevice(index.device, dev)) index.device = dev;
    }
    if (changed) {
      const sealed = sealFile(cfg, Buffer.from(JSON.stringify(index)));
      const tombW = revived ? tombOp(cfg, root, tomb.t) : null;
      guard = fileGuard(store, [
        { name: indexName, allowed: [indexRaw, sealed] },
        { name: tomb.name, allowed: [tomb.raw, ...(tombW ? [tombW.buf] : [])] },
        { name: ren.name, allowed: [ren.raw] },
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
// 다른 PC가 이 PC의 이름을 바꿨으면(올리기 전에, 또는 올리는 사이에) 새 이름을 받아 써서(cfg.machine 도 바뀐다) 새 이름 아래로 다시 한다.
export async function backupMany(cfg, entries, opts = {}) {
  for (let i = 0; ; i++) {
    try {
      return await backupManyOnce(cfg, entries, opts);
    } catch (e) {
      if (e.code !== "MACHINE_RENAMED" || i >= 2) throw e;
      const store = openStore(cfg, { patient: opts.patient });
      const { root } = await keyContext(cfg, store);
      await followRenameIn(cfg, store, root);
    }
  }
}

async function backupManyOnce(cfg, entries, { onProgress, patient } = {}) {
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

  // 이 PC의 이름이 바뀌었으면 예전 이름으로 올리지 않는다 (backupMany 가 새 이름을 받아 쓰고 다시 한다)
  const renamed = renamedTo((await readRenames(cfg, store, root)).r, cfg.machine);
  if (renamed) throw new MachineRenamedError(cfg.machine, renamed);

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

// interval: 그 PC의 자동 백업 간격(분, 0 = 끔). 이 PC는 이 PC의 설정, 다른 PC는 저장소에 적힌 그 PC의 설정 (아래 'PC마다의 백업 설정').
//   저장소에 적힌 것이 없거나 읽지 못하면 null (모름).
export async function listMachines(cfg) {
  const { store, root } = await open(cfg);
  // 다른 PC가 이 PC의 이름을 바꿨으면 먼저 받아 쓴다 (isThisMachine 이 새 이름에 붙게). 실패해도 목록은 그대로 보여 준다.
  await followRenameIn(cfg, store, root).catch(() => null);
  const names = await store.list(at(root, "machines"));
  // 한 PC의 기록을 못 읽어도(다른 키로 올린 경우 등) 나머지는 보여 주고, 그 PC에만 이유를 붙인다.
  return Promise.all(
    names.map(async (m) => {
      const isThisMachine = m === cfg.machine;
      const interval = isThisMachine ? cfg.interval : isName(m) ? ((await readSettings(cfg, store, root, m).catch(() => null))?.s?.interval ?? null) : null;
      const base = { machine: m, isThisMachine, interval };
      // platform·home: 이 PC는 지금 값, 다른 PC는 그 PC의 인덱스에 적힌 값 (예전 PC는 null).
      const here = isThisMachine ? thisDevice() : null;
      try {
        const index = await readIndex(cfg, store, root, m);
        return { ...base, ...(here ?? cleanDevice(index.device)), sessions: Object.keys(index.sessions).length };
      } catch (e) {
        return { ...base, ...(here ?? cleanDevice(null)), sessions: null, error: e.message };
      }
    }),
  );
}

// ---------- PC마다의 백업 설정 ----------
//
// <root>/machines/<PC>/settings.json(.enc): { v: 1, interval, updatedAt, applied }
//   interval: 그 PC가 쓸 자동 백업 간격(분, 0 = 끔). updatedAt: 그 값을 정한 시각 (ISO).
//   applied: 그 PC가 받아 쓴 설정의 updatedAt. updatedAt 과 다르면 그 PC가 아직 받아 쓰지 않았다 (pending).
// 다른 PC(대시보드)가 그 PC의 간격을 여기 적어 두면, 그 PC는 다음 실행 때(업로드 프로세스, SessionStart 훅, `tensei status`·`config`,
// 대시보드) 읽어서 자기 설정(config.json)에 쓰고 applied 를 적는다 (lib/uploader.mjs 의 syncSettings).
// 이 PC에서 직접 바꾸면(`tensei config --interval`, 대시보드) 이 PC의 설정과 함께 여기에도 적는다.
// 둘이 다르면 시각(updatedAt 과 config.json 의 intervalAt)이 더 새로운 쪽을 따른다. 시각은 늘 지난번보다 뒤로 정하므로
// (nextStamp) 같은 쪽에서 이어 바꾼 것의 순서는 PC마다 시계가 달라도 뒤집히지 않는다.
// 다른 PC의 기록과 같이 암호화하고, 키를 바꾸면(rekey) 함께 옮기며, PC를 지우면 함께 지운다 (machines/<PC>/ 아래라서).
// 저장소에 없는 PC(아직 아무것도 올리지 않았거나 지운 PC)의 설정은 만들지 않는다 (지운 PC가 목록에 되살아나지 않게).

const settingsRel = (m) => `machines/${m}/settings.json`;

// 저장소에서 읽은 설정을 확인한다. 형식이 틀리면 null (읽지 못한 것으로 본다).
export function cleanSettings(o) {
  if (!o || typeof o !== "object" || !validInterval(o.interval) || !isStamp(o.updatedAt)) return null;
  return { v: 1, interval: o.interval, updatedAt: o.updatedAt, applied: isStamp(o.applied) ? o.applied : null };
}

// 반환: { s, name, raw } — s: 확인한 설정 (없거나 읽지 못하면 null), raw: 저장소에 있는 그대로 (없으면 null)
// 키가 있으면 암호문만 읽는다 (getFileNamed 와 같은 까닭). 풀리지 않거나 형식이 틀린 파일은 없는 것처럼 다룬다 (bad: true).
async function readSettings(cfg, store, root, machine) {
  const name = encName(cfg, at(root, settingsRel(machine)));
  const raw = await store.read(name);
  if (!raw) return { s: null, name, raw: null };
  let s = null;
  try {
    s = cleanSettings(JSON.parse((cfg.key ? decrypt(raw, cfg.key) : raw).toString("utf8")));
  } catch {
    /* 아래에서 bad */
  }
  return { s, name, raw, ...(s ? {} : { bad: true }) };
}

// 설정 하나를 커밋 하나로 쓴다. 커밋 직전마다 키 표식, 읽은 설정 파일, 삭제 기록이 그대로인지 확인한다
// (그 사이 다른 PC가 같은 설정을 바꿨으면 STORE_CHANGED → 부른 쪽이 처음부터 다시, 그 PC가 지워졌으면 쓰지 않는다).
async function writeSettings(cfg, store, root, keyId, machine, cur, next) {
  const tomb = await readTomb(cfg, store, root);
  if (machineGone(tomb.t, machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: [] });
  const buf = sealFile(cfg, Buffer.from(JSON.stringify(next)));
  const guard = fileGuard(store, [
    { name: cur.name, allowed: [cur.raw, buf] },
    { name: tomb.name, allowed: [tomb.raw] },
  ]);
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    beforeCommit: async () => {
      await assertSameKey(store, root, keyId);
      await guard();
    },
  });
  await batch.put(cur.name, buf, "settings");
  await batch.commit();
}

// 대시보드에 보이는 모양: { machine, interval, pending, updatedAt }
const settingsView = (machine, s) => ({ machine, interval: s?.interval ?? null, pending: !!s && s.applied !== s.updatedAt, updatedAt: s?.updatedAt ?? null });

async function machineNames(store, root, machine) {
  const names = await store.list(at(root, "machines"));
  if (!names.includes(machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names });
  return names;
}

// GET /api/machine-settings. 이 PC는 이 PC의 설정 (pending false), 다른 PC는 저장소에 적힌 그 PC의 설정.
// 다른 PC의 설정이 저장소에 없거나 읽지 못하면 interval·updatedAt 은 null.
export async function getMachineSettings(cfg, machine) {
  checkName(machine, "machine");
  if (machine === cfg.machine) return { machine, interval: cfg.interval, pending: false, updatedAt: cfg.intervalAt ?? null };
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const { store, root } = await open(cfg);
  await machineNames(store, root, machine);
  return settingsView(machine, (await readSettings(cfg, store, root, machine)).s);
}

// 다른 PC의 간격을 저장소에 적는다 (그 PC가 다음 실행 때 받아 쓴다). 이 PC는 uploader.setIntervalMinutes 로 한다.
// 이미 같은 간격을 적어 두었으면 커밋하지 않는다. 반환: getMachineSettings 와 같은 모양
export async function setMachineSettings(cfg, { machine, interval }) {
  checkName(machine, "machine");
  const iv = parseInterval(interval);
  if (machine === cfg.machine) throw coded("BAD_REQUEST", "ui.badRequest");
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const store = openStore(cfg);
  return retryChanged(async () => {
    const { root, keyId } = await keyContext(cfg, store);
    await machineNames(store, root, machine);
    const cur = await readSettings(cfg, store, root, machine);
    if (cur.s?.interval === iv) return settingsView(machine, cur.s);
    const next = { v: 1, interval: iv, updatedAt: nextStamp(cur.s?.updatedAt ?? null), applied: null };
    await writeSettings(cfg, store, root, keyId, machine, cur, next);
    return settingsView(machine, next);
  });
}

// 저장소에 적힌 이 PC의 설정과 이 PC의 설정(config.json)을 맞춘다.
//   - 저장소 쪽이 더 새로우면 (다른 PC가 대시보드에서 바꿈) 이 PC의 간격을 그 값으로 바꾸고, 받아 썼다고(applied) 적는다.
//   - 이 PC 쪽이 더 새로우면 (직접 바꿨는데 저장소에 적지 못했던 경우 등) 저장소에 적는다.
//     이 PC에서 한 번도 간격을 정하지 않았으면(intervalAt 없음) 적지 않는다 (기본값만으로 커밋을 만들지 않게).
//   - localWins: 이 PC에서 방금 직접 바꿨다. 저장소에 그보다 새 값이 있어도 이 PC의 값을 그보다 뒤의 시각으로 적는다.
// 이 PC가 저장소에 없거나(아직 아무것도 올리지 않음) 지워졌으면 아무것도 쓰지 않는다.
// 반환: { action: "none" | "applied" | "recorded" | "skipped", interval, previous? }
export async function syncOwnSettings(cfg, { localWins = false } = {}) {
  if (!cfg.backend) return { action: "skipped", interval: cfg.interval };
  checkName(cfg.machine, "machine");
  const store = openStore(cfg);
  return retryChanged(async () => {
    const { root, keyId } = await keyContext(cfg, store);
    // 다른 PC가 이 PC의 이름을 바꿨으면 먼저 받아 쓴다 (업로드 프로세스·SessionStart 훅·`tensei status` 가 여기를 거친다).
    // 설정 파일도 이름과 함께 옮겨졌으므로 아래는 새 이름으로 한다.
    await followRenameIn(cfg, store, root);
    const machine = cfg.machine;
    const { t: tomb } = await readTomb(cfg, store, root);
    if (machineGone(tomb, machine)) return { action: "skipped", interval: cfg.interval };
    const cur = await readSettings(cfg, store, root, machine);
    const local = loadConfig();
    const s = cur.s;
    const storeNewer = !!s && (!local.intervalAt || s.updatedAt > local.intervalAt || (s.updatedAt === local.intervalAt && s.interval !== local.interval));
    if (storeNewer && !localWins) {
      const previous = local.interval;
      saveInterval(s.interval, s.updatedAt);
      if (s.applied !== s.updatedAt) await writeSettings(cfg, store, root, keyId, machine, cur, { ...s, applied: s.updatedAt });
      return { action: "applied", interval: s.interval, previous };
    }
    if (s && !localWins && s.updatedAt === local.intervalAt) {
      // 같은 설정이다. 받아 쓴 표시만 남아 있지 않으면 적는다.
      if (s.applied !== s.updatedAt) await writeSettings(cfg, store, root, keyId, machine, cur, { ...s, applied: s.updatedAt });
      return { action: "none", interval: local.interval };
    }
    if (!local.intervalAt) return { action: "none", interval: local.interval };
    if (!cur.raw && !(await store.list(at(root, "machines"))).includes(machine)) return { action: "none", interval: local.interval };
    let stamp = local.intervalAt;
    // 직접 바꾼 값이 저장소의 값보다 뒤가 되게 (그 사이 다른 PC가 적어 둔 값이 있어도 방금 바꾼 것을 따른다)
    if (s && s.updatedAt >= stamp) {
      stamp = nextStamp(s.updatedAt);
      saveInterval(local.interval, stamp);
    }
    if (s && s.interval === local.interval && s.updatedAt === stamp && s.applied === stamp) return { action: "none", interval: local.interval };
    await writeSettings(cfg, store, root, keyId, machine, cur, { v: 1, interval: local.interval, updatedAt: stamp, applied: stamp });
    return { action: "recorded", interval: local.interval };
  });
}

// 저장소 경로와 파일 경로에 들어가는 값은 형식을 확인한다 (경로 탈출 방지).
// what: "session" (세션 ID) | "machine" (컴퓨터 이름)
function checkName(v, what) {
  if (!isStoreName(v)) {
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
    // 올리는 사이 이 PC의 이름이 바뀌었다: 새 이름을 받아 쓰고 알린다 (받은 대화 기록 파일은 그대로. 다시 이어받으면 새 이름으로 올라간다).
    if (e.code === "MACHINE_RENAMED") await followRenameIn(cfg, store, root).catch(() => null);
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
// 바통도 없고 저장소의 어느 PC 인덱스에도 없는 세션(지웠거나 처음부터 없던 세션)은 바통을 만들지 않는다
// (지운 세션의 바통이 다시 생기거나, 이 PC의 '지움' 표시가 풀리지 않게). 바통이 있으면(0.1 PC가 쥔 것 포함) 그대로 가져온다.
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
    (tomb.t.sessions[machine] ??= Object.create(null))[sessionId] = new Date().toISOString();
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
    return { machine, sessionId, title: shownTitle(meta), files: files.length, batonRemoved };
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

// ---------- PC 이름 바꾸기 ----------
//
// 대시보드(POST /api/rename-machine)가 쓴다. 이 PC도, 다른 PC도 바꿀 수 있다. 한 번에 (GitHub 은 트리·커밋 하나, GitLab 은 커밋 API 하나):
//   - machines/<예전 이름>/ 아래 모든 파일(대화 조각, 백업 설정, 그 밖의 파일)을 machines/<새 이름>/ 으로 내용 그대로 옮긴다.
//     조각을 다시 올리지 않는다 (GitHub 은 같은 blob, GitLab 은 move). 암호문은 경로와 묶여 있지 않아 옮겨도 그대로 풀린다.
//   - 인덱스는 세션마다 PC 이름(machine, restoredFrom)이 들어 있어 새 이름으로 고쳐 다시 암호화해 새 자리에 쓰고, 예전 것은 지운다.
//   - 그 PC를 가리키는 바통(holder, from)을 새 이름으로 고친다 (그 PC가 새 이름으로 계속 이어가게).
//   - 삭제 기록에서 그 PC의 지운 세션 항목을 새 이름으로 옮긴다 (새 이름으로 올리기 시작해도 지운 세션이 되살아나지 않게).
//   - 이름 기록(renamed.json)에 예전 이름 → 새 이름을 적는다. 다른 PC면 그 PC가 다음 실행 때 이걸 보고 자기 이름을 바꾼다 (위 '이름을 바꾼 PC').
// 이 PC의 이름이면 업로드 잠금을 잡고 하며 (올리는 중이면 끝나기를 기다린다), 끝나면 이 PC의 설정과 로컬 상태도 바로 새 이름으로 바꾼다.
// 읽은 인덱스·삭제 기록·이름 기록·고칠 바통이 커밋 직전까지 그대로인지 확인하고, 아니면 처음부터 다시 한다 (세 번까지).
//   다른 PC가 그 사이 예전 이름으로 올리던 것은, 그쪽이 커밋 직전에 인덱스·이름 기록이 바뀐 것을 알아보고 새 이름으로 다시 올린다
//   (예전 이름 아래에 이미 닿은 조각은 그 PC가 새 이름을 받아 쓸 때 치운다).
// 폴더는 커밋이 없어 차례로 한다: 새 자리에 복사 → 새 인덱스·삭제 기록·바통 → 이름 기록 → 예전 자리 지우기.
//   예전 자리를 지우기 전에 멈추면 (그 사이 바뀜 등) 새 자리에 복사한 것을 지우고 고쳐 쓴 파일을 되돌린다.
// 새 이름은 컴퓨터 이름 규칙(isStoreName)을 따라야 한다. 저장소에 있는 PC의 이름(대소문자만 달라도. 대소문자를 가리지 않는 폴더·체크아웃에서
// 두 PC가 섞이지 않게), 지운 PC의 이름, 이름을 바꾼 다른 PC의 예전 이름이면 MACHINE_EXISTS (params.reason: "exists" | "deleted" | "renamed").
// 같은 이름으로 바꾸면 아무것도 하지 않는다.
// 반환: { machine: <새 이름>, thisMachine }
export async function renameMachine(cfg, { machine, to } = {}) {
  checkName(machine, "machine");
  const next = typeof to === "string" ? to.trim() : to;
  if (!isStoreName(next)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalidValue", undefined, { value: typeof to === "string" ? to : String(to ?? "") });
  if (!cfg.backend) throw coded("NOT_CONFIGURED", "err.notConfigured");
  const thisMachine = machine === cfg.machine;
  // 이 PC의 이름을 환경 변수로 정해 쓰는 중이면 설정 파일을 바꿔도 소용이 없다 (예전 이름으로 계속 올리게 된다)
  if (thisMachine && process.env.TENSEI_MACHINE) throw coded("MACHINE_ENV", "err.machineEnv");
  const store = openStore(cfg);
  const run = () => retryChanged(() => renameMachineOnce(cfg, store, machine, next));
  if (!thisMachine) {
    await run();
    return { machine: next, thisMachine };
  }
  await withLock(
    WORKER_LOCK,
    () =>
      withLock(INDEX_LOCK, async () => {
        if ((await run()).changed) adoptRenameLocal(cfg, store, machine, next);
      }),
    { wait: 10 * 60 * 1000, busyKey: "err.renameBusy", busyCode: "BUSY" },
  );
  return { machine: next, thisMachine };
}

async function renameMachineOnce(cfg, store, machine, to) {
  const { root, keyId } = await keyContext(cfg, store);
  const names = await store.list(at(root, "machines"));
  const tomb = await readTomb(cfg, store, root);
  if (!names.includes(machine) || machineGone(tomb.t, machine)) throw coded("MACHINE_NOT_FOUND", "err.machineNotFound", { machine, machines: names.filter((n) => !machineGone(tomb.t, n)) });
  if (to === machine) return { changed: false };
  const ren = await readRenames(cfg, store, root);
  const same = (n) => n.toLowerCase() === to.toLowerCase();
  const reason = names.some(same)
    ? "exists"
    : Object.keys(tomb.t.machines).some(same)
      ? "deleted"
      : Object.keys(ren.r.machines).some((n) => same(n) && renamedTo(ren.r, n) !== machine)
        ? "renamed"
        : null;
  if (reason) throw coded("MACHINE_EXISTS", `err.machineExists.${reason}`, { machine: to, reason });
  const files = await store.listAll(at(root, `machines/${machine}`));
  if ((await store.listAll(at(root, `machines/${to}`))).length) throw coded("MACHINE_EXISTS", "err.machineExists.exists", { machine: to, reason: "exists" });
  const oldDir = at(root, `machines/${machine}/`);
  const moved = (p) => at(root, `machines/${to}/`) + p.slice(oldDir.length);

  // 인덱스: 세션마다의 PC 이름을 고쳐 다시 암호화한다 (못 읽으면 여기서 멈춘다. 고치지 못한 인덱스를 옮기지 않는다)
  const idx = await readIndexFile(cfg, store, root, machine);
  let newIndex = null;
  if (idx.raw) {
    for (const meta of Object.values(idx.index.sessions ?? {})) {
      if (!meta || typeof meta !== "object") continue;
      if (meta.machine === machine) meta.machine = to;
      if (meta.restoredFrom === machine) meta.restoredFrom = to;
    }
    newIndex = { path: moved(idx.name), buf: sealFile(cfg, Buffer.from(JSON.stringify(idx.index))), before: null };
  }

  // 그 PC를 가리키는 바통. 읽은 그대로의 파일(raw)을 함께 두어 커밋 직전까지 그대로인지 견준다 (그 사이 다른 PC가 가져갔으면 다시).
  // 못 읽는 바통(다른 키 등)은 건드리지 않는다.
  const ids = new Set();
  for (const f of await store.listAll(at(root, "batons"))) {
    const m = f.slice(at(root, "batons/").length).match(/^(.+)\.json(\.enc)?$/);
    if (m && isName(m[1])) ids.add(m[1]);
  }
  const batons = (
    await mapPool([...ids].sort(), 6, async (id) => {
      const k = batonKey(root, id);
      try {
        const [encRaw, plainRaw] = await Promise.all([cfg.key ? store.read(`${k}.enc`) : null, !cfg.key || !root ? store.read(k) : null]);
        const b = pickBaton(cfg, encRaw, plainRaw)?.baton;
        if (!b || (b.holder !== machine && b.from !== machine)) return null;
        const nb = { ...b, holder: b.holder === machine ? to : b.holder, ...(b.from === machine ? { from: to } : {}) };
        const before = { [`${k}.enc`]: encRaw, [k]: plainRaw };
        return batonWrites(cfg, root, id, nb).map((o) => ({ ...o, before: before[o.path] ?? null }));
      } catch {
        return null;
      }
    })
  ).filter(Boolean);
  const batonOpsAll = batons.flat();

  // 삭제 기록: 그 PC의 지운 세션 항목을 새 이름으로 (새 이름에 남아 있던 예전 항목은 버린다)
  let tombW = null;
  const gone = tomb.t.sessions[machine];
  if (gone || hasOwn(tomb.t.sessions, to)) {
    delete tomb.t.sessions[to];
    if (gone) {
      tomb.t.sessions[to] = gone;
      delete tomb.t.sessions[machine];
    }
    tombW = { ...tombOp(cfg, root, tomb.t), before: tomb.raw };
  }

  // 이름 기록: 예전 이름 → 새 이름. 이 PC를 가리키던 예전 이름들도 새 이름으로, 새 이름 자신의 항목(되돌리기)은 뺀다.
  for (const e of Object.values(ren.r.machines)) if (e.to === machine) e.to = to;
  delete ren.r.machines[to];
  ren.r.machines[machine] = { to, at: new Date().toISOString() };
  const renW = { ...renamesOp(cfg, root, ren.r), before: ren.raw };

  let checkFailed = false;
  const guard = fileGuard(store, [
    { name: idx.name, allowed: [idx.raw] },
    ...(newIndex ? [{ name: newIndex.path, allowed: [null, newIndex.buf] }] : []),
    { name: tomb.name, allowed: [tomb.raw, ...(tombW ? [tombW.buf] : [])] },
    { name: ren.name, allowed: [ren.raw, renW.buf] },
    ...batonOpsAll.map((o) => ({ name: o.path, allowed: [o.before, o.buf] })),
  ]);
  const batch = store.batch({
    message: COMMIT_MESSAGE,
    atomic: true,
    beforeCommit: async () => {
      try {
        await assertSameKey(store, root, keyId);
        await guard();
      } catch (e) {
        checkFailed = true;
        throw e;
      }
    },
  });
  const undo = []; // 폴더: 도중에 멈추면 되돌릴 것
  let committing = false;
  try {
    for (const f of files) {
      if (newIndex && f === idx.name) {
        batch.remove(f, { known: true });
        continue;
      }
      await batch.move(f, moved(f));
      undo.push({ path: moved(f), copy: true });
    }
    // 이름 기록은 맨 끝에 (폴더에서 그 PC가 이걸 보고 새 이름으로 올리기 시작할 때는 나머지가 모두 새 자리에 있게)
    for (const o of [...(newIndex ? [newIndex] : []), ...(tombW ? [tombW] : []), ...batonOpsAll, renW]) {
      await batch.put(o.path, o.buf, "rename");
      undo.push(o);
    }
    committing = true;
    await batch.commit();
  } catch (e) {
    if (store.kind === "folder" && (!committing || checkFailed)) await undoFolder(store, undo);
    throw e;
  }
  return { changed: true };
}

// 폴더에서 PC 이름 바꾸기가 예전 자리를 지우기 전에 멈췄을 때: 새 자리에 복사한 것을 지우고, 고쳐 쓴 파일은 읽었던 그대로 되돌린다.
// 그 사이 다른 PC가 다시 바꾼 파일(이 묶음이 쓴 내용과 다른 것)은 그대로 둔다. 실패해도 넘어간다.
async function undoFolder(store, undo) {
  for (const u of undo.reverse()) {
    try {
      if (u.copy) {
        await store.remove(u.path);
        continue;
      }
      const cur = await store.read(u.path);
      if (!cur || !cur.equals(u.buf)) continue;
      if (u.before) await store.write(u.path, u.before);
      else await store.remove(u.path);
    } catch {
      /* 되돌리지 못한 것은 남는다 */
    }
  }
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
      if (isName(id)) all.push({ machine: m, sessionId: id, title: s?.title ?? NO_TITLE, titleSource: s?.titleSource ?? null, messages: s?.messages ?? null, updatedAt: s?.updatedAt ?? null });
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
// freshKey: 저장소 바꾸기(uploader.changeStore)에서만 켠다. 이 PC의 지금 키는 새 저장소의 표식이 그 키로 풀릴 때만 쓰고,
//   아무 PC도 쓰지 않은 저장소에는 새 키를 만든다 (예전 저장소의 연결 코드로 새 저장소까지 열리지 않게).
//   opts 가 아니라 따로 받는다: POST /api/setup 은 요청 본문을 opts 로 그대로 넘기므로, 본문으로는 켤 수 없게.
export async function setup(opts, { freshKey = false } = {}) {
  const { resolveRepo } = await import("./stores.mjs");
  const prev = loadConfig();
  const link = opts.connect ? parseConnectCode(opts.connect) : null;
  const join = !!(link || opts.join);
  const machine = (opts.machine || prev.machine || "").trim();
  const backend = link?.backend ?? opts.backend;
  if (!isStoreName(machine)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalid");
  if (!["github", "gitlab", "folder"].includes(backend)) throw coded("BACKEND_INVALID", "err.backendInvalid");
  if (backend === "folder" && !opts.store) throw coded("FOLDER_REQUIRED", "err.folderRequired");
  if (backend !== "folder" && opts.encrypt === false) throw coded("ENCRYPTION_REQUIRED", "err.encryptionRequired");
  const passedKey = (link ? link.key : opts.key)?.trim() || null;
  // 연결 코드에 키가 없으면 암호화 없이 쓰는 폴더다. 그 밖의 연결에는 키가 꼭 있어야 한다.
  if (join && !passedKey && !(link && backend === "folder")) throw coded("CONNECT_CODE_REQUIRED", "err.connectRequired", { machines: [] });
  const host = checkHost((link ? link.host : opts.host)?.trim() || undefined);
  // --host 없이 GitLab 을 고르면 gitlab.com 이다. GITLAB_HOST 가 다른 서버면 회사 서버를 쓰려던 것일 수 있다:
  // 그 서버용 토큰을 gitlab.com 에 보내 '권한 없음'으로 헷갈리게 하지 말고 --host 를 적으라고 알린다.
  const envHost = process.env.GITLAB_HOST?.trim();
  if (backend === "gitlab" && !link && !host && envHost && !isDefaultGitlabHost(envHost)) {
    throw coded("GITLAB_HOST_AMBIGUOUS", "err.gitlabHostFromEnv", { envHost: envHost.replace(/^https?:\/\//i, "").replace(/\/+$/, "").slice(0, 80) });
  }
  const repoIn = (link ? link.repo : opts.repo)?.trim() || undefined;
  const repo = backend === "folder" ? undefined : await resolveRepo({ backend, repo: repoIn, host });
  const store = backend === "folder" ? folderPath(opts.store) : undefined;

  // 키: 넘겨받은 키 > 이미 있는 키 (연결할 때는 넘겨받은 키만). 설정을 저장하기 전에 저장소를 먼저 확인한다.
  let key = join ? passedKey : passedKey || prev.key || null;
  const s = openStore({ backend, repo, host, store, key });
  const made = await s.ensure({ create: !join });
  // GitHub·GitLab: 무언가 쓰기 전에, 이 토큰으로 쓸 수 있는지 (읽기 전용 범위·Reporter 역할이면 표식 커밋에서야 실패한다)
  await s.checkWrite?.();
  const marker = made === "exists" ? await readMarker(s) : null;
  const all = made === "exists" ? await s.list(at(marker?.root ?? "", "machines")) : [];
  const others = all.filter((m) => m !== machine);
  const who = others.join(", ");
  if (backend === "folder" && made === "exists" && !marker && !all.length) {
    // 연결: 동기화가 아직 내용을 받지 않은 빈 폴더다. 여기에 새 키·표식을 쓰면 동기화가 따라잡은 뒤 원래 저장소와 엇갈린다.
    if (join) throw coded("FOLDER_EMPTY_ON_JOIN", "err.folderEmptyOnJoin", { path: store });
    // 새로 만들기: tensei 와 상관없는 파일이 있는 폴더(동기화 폴더 맨 위 등)에 조용히 파일을 늘어놓지 않는다.
    const stray = (await s.list("")).filter((n) => !IGNORED_TOP.has(n.toLowerCase()) && !n.startsWith("."));
    if (stray.length && !opts.allowNonEmpty) throw coded("FOLDER_NOT_EMPTY", "err.folderNotEmpty", { path: store, suggest: path.join(store, "tensei") });
  }

  if (freshKey && !passedKey) {
    // 표식이 지금 키로 풀리지 않음 = 다른 키를 쓰는 PC들의 저장소. 아래에서 연결 코드가 필요하다고 알린다 (KEY_MISMATCH 대신).
    if (marker && !proofOk(marker, key)) key = null;
    // 아무 PC도 쓰지 않은 저장소: 지금 키를 쓰지 않고 아래에서 새 키를 만든다.
    if (!marker && !all.length) key = null;
  }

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
  // 키 없는 연결 코드(암호화 없이 쓰는 폴더)로 연결할 때는 새 키를 만들지 않는다 (다른 PC들이 모르는 키가 된다).
  else if (!key && opts.encrypt !== false && !(link && !passedKey)) {
    key = newKey();
    createdKey = true;
  }
  // 키 표식이 없으면 만든다 (새 저장소, 또는 0.1 에서 쓰던 저장소). 위에서 키를 확인한 뒤라 안전하다.
  const wroteMarker = !!(key && !marker);
  if (wroteMarker) await writeMarker(s, key, newKeyId(), "");
  try {
    return await finishSetup();
  } catch (e) {
    // 새로 만든 키의 표식을 썼는데 그 뒤에 실패했다 (이 PC에 키를 저장하기 전): 표식을 지운다.
    // 남겨 두면 그 키는 어느 PC에도 없어, 다시 init 하면 '연결 코드가 필요합니다'에서 막힌다.
    if (wroteMarker && createdKey) await s.remove(MARKER, COMMIT_MESSAGE).catch(() => {});
    throw e;
  }
  async function finishSetup() {
  // 저장소에서 지운 PC 이름으로 다시 연결하면 (사용자가 직접 고른 이름이다) 삭제 기록에서 그 PC를 빼고 다시 쓴다.
  // 그 PC가 예전에 올린 기록(조각 해시)은 저장소에 없으니, 다음 백업은 처음부터 다 올린다.
  // 다른 PC의 예전 이름(이름을 바꾼 기록)으로 연결해도 마찬가지로 그 기록을 뺀다. 그러지 않으면 이 PC가 바로 그 PC의 새 이름으로 바뀐다.
  let rejoined = false;
  if (made === "exists") {
    const sroot = marker?.root ?? "";
    const scfg = { backend, key };
    const tomb = await readTomb(scfg, s, sroot);
    const ren = await readRenames(scfg, s, sroot);
    const ops = [];
    if (machineGone(tomb.t, machine)) {
      delete tomb.t.machines[machine];
      ops.push(tombOp(scfg, sroot, tomb.t));
      rejoined = true;
    }
    if (hasOwn(ren.r.machines, machine)) {
      delete ren.r.machines[machine];
      ops.push(renamesOp(scfg, sroot, ren.r));
    }
    if (ops.length) await s.writeBatch(ops, COMMIT_MESSAGE);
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
}

// 동기화 폴더 맨 위에 흔히 있는, tensei 와 상관없다고 보지 않는 이름들 (점으로 시작하는 이름도 무시한다)
const IGNORED_TOP = new Set(["desktop.ini", "thumbs.db", "icon\r"]);

// 폴더 경로: 앞의 ~ 를 홈 폴더로 (Windows 의 cmd·PowerShell, 따옴표 안의 ~ 는 셸이 풀어 주지 않는다) 바꾼 뒤 절대 경로로.
export function folderPath(p) {
  const s = String(p ?? "").trim();
  const expanded = s === "~" ? os.homedir() : /^~[\\/]/.test(s) ? path.join(os.homedir(), s.slice(2)) : s;
  return path.resolve(expanded);
}
// 대시보드에서 받은 폴더 경로: 상대 경로는 받지 않는다 (서버의 작업 폴더는 사용자에게 아무 뜻이 없다).
export function isAbsoluteFolder(p) {
  const s = String(p ?? "").trim();
  return s === "~" || /^~[\\/]/.test(s) || path.isAbsolute(s);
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

const isName = isStoreName;
// 예전 위치의 파일: root "" 면 machines/ 와 batons/ 아래, 그리고 맨 위의 삭제 기록·이름 기록. 아니면 k/<예전 키 ID>/ 아래 전체.
const oldFilesOf = async (store, root) => {
  if (root) return store.listAll(root);
  const tombs = await Promise.all([TOMB_REL, `${TOMB_REL}.enc`, RENAMES_REL, `${RENAMES_REL}.enc`].map(async (p) => ((await store.read(p)) ? p : null)));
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
    // PC마다의 백업 설정도 옮긴다. 읽지 못하는 설정은 옮기지 않는다 (그 PC가 다음 실행 때 자기 설정을 다시 적는다).
    for (const m of [...machineNames].sort()) {
      const st = await readSettings(cfg, store, oldRoot, m);
      if (!st.s) continue;
      sources.add(st.name);
      await put(settingsRel(m), Buffer.from(JSON.stringify(st.s)));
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
    // 이름을 바꾼 PC 기록도 옮긴다 (아직 새 이름을 받아 쓰지 않은 PC가 키를 바꾼 뒤에도 알아보게). 못 읽으면 전체 중단.
    const renamed = await getFileNamed(cfg, store, at(oldRoot, RENAMES_REL));
    if (renamed) {
      sources.add(renamed.name);
      await put(RENAMES_REL, Buffer.from(JSON.stringify(cleanRenames(JSON.parse(renamed.buf.toString("utf8"))))));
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
