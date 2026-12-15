// 설정 파일, 자동 백업 간격, 메시지 언어
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { isPlainObject, isStoreName, readJson } from "../local.mjs";
import { claudeHome, configPath, keyPath, tenseiHome } from "../env.mjs";
import { coded } from "../errors.mjs";
import { normalizeLang, resolveLang, SUPPORTED, t as tx } from "../i18n.mjs";
import { readSecret, writeSecret } from "./keys.mjs";

// 설정 파일 경로. 안에서는 configPath() (lib/env.mjs) 로 부를 때마다 읽는다.
// CONFIG_PATH 는 바깥에 보이는 예전 이름이라 남긴다: 이 파일을 불러올 때의 TENSEI_HOME 기준 값이다.
export { configPath };
export const CONFIG_PATH = configPath();

// 저장소에 남는 커밋 메시지. 컴퓨터 이름·세션 ID·메시지 수 같은 정보를 넣지 않는다.
export const COMMIT_MESSAGE = "tensei: sync";

// ---------- 설정 ----------

// config.json 을 그대로 읽는다 (고쳐 쓸 때 모르는 값도 남기려고). 없거나, 깨졌거나, 객체가 아니면 null.
export function readConfigFile() {
  const f = readJson(configPath(), null);
  return isPlainObject(f) ? f : null;
}

// config.json 에서 읽은 값을 확인한다. 형식이 틀린 값은 빼고(없는 것처럼), 아래 loadConfig 가 기본값을 쓴다.
// machine: 저장소 경로에 들어가므로 isStoreName 인 것만 ('/', '..' 등이 섞인 이름은 이 컴퓨터 이름으로).
// backend·store·repo·host: 비어 있지 않은 문자열만. interval·intervalAt·lang 은 loadConfig 와 같은 규칙으로.
/** @returns {{ machine?: string, backend?: string, store?: string, repo?: string, host?: string, interval?: number, intervalAt?: string, lang?: string }} */
export function cleanConfigFile(o) {
  const f = isPlainObject(o) ? o : {};
  /** @type {ReturnType<typeof cleanConfigFile>} */
  const c = {};
  if (isStoreName(f.machine)) c.machine = f.machine;
  for (const k of ["backend", "store", "repo", "host"]) if (typeof f[k] === "string" && f[k]) c[k] = f[k];
  if (validInterval(f.interval)) {
    c.interval = f.interval;
    if (isStamp(f.intervalAt)) c.intervalAt = f.intervalAt;
  }
  const lang = normalizeLang(f.lang);
  if (lang) c.lang = lang;
  return c;
}

/** @returns {import("../types.mjs").Config} */
export function loadConfig() {
  // 아직 init 전이면 빈 설정
  const file = cleanConfigFile(readConfigFile());
  // 예전 형식(store 만 있음) 호환
  if (!file.backend && file.store) file.backend = "folder";
  let key = process.env.TENSEI_KEY || null;
  if (!key) {
    try {
      key = fs.readFileSync(keyPath(), "utf8").trim() || null;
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
    claudeHome: claudeHome(),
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

export const validInterval = (v) => Number.isInteger(v) && (v === 0 || (v >= INTERVAL_MIN && v <= INTERVAL_MAX));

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
  const file = readConfigFile() ?? {};
  if (!file.backend && !file.store) throw coded("NOT_CONFIGURED", "err.notConfiguredInit");
  const intervalAt = isStamp(at) ? at : nextStamp(isStamp(file.intervalAt) ? file.intervalAt : null);
  fs.writeFileSync(configPath(), JSON.stringify({ ...file, interval, intervalAt }, null, 2));
  return interval;
}

// 설정을 정한 시각. toISOString 형식만 받는다 (문자열 그대로 견주므로 형식이 같아야 순서가 맞다).
export const isStamp = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(v) && !Number.isNaN(Date.parse(v));

// 지금 시각. 다만 prev 보다는 늘 뒤 (그 사이 시계가 뒤로 갔거나 다른 PC의 시계가 앞서 있어도 순서가 뒤집히지 않게).
export const nextStamp = (prev) => new Date(Math.max(Date.now(), prev ? Date.parse(prev) + 1 : 0)).toISOString();

// ---------- 메시지 언어 ----------
//
// `tensei config --lang ko|en|auto`, 대시보드가 쓴다. config.json 의 lang 만 바꾸며, 저장소를 설정하기 전에도 된다.
export function saveLang(v) {
  const s = String(v ?? "").trim().toLowerCase();
  const lang = s === "auto" ? "auto" : SUPPORTED.includes(s) ? s : null;
  if (!lang) throw coded("LANG_INVALID", "err.langInvalid", { value: String(v ?? "").slice(0, 20) });
  const file = readConfigFile() ?? {};
  if (lang === "auto") delete file.lang;
  else file.lang = lang;
  fs.mkdirSync(tenseiHome(), { recursive: true });
  fs.writeFileSync(configPath(), JSON.stringify(file, null, 2));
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

export function saveConfig({ machine, backend, store, repo, host }, key) {
  if (!isStoreName(machine)) throw coded("MACHINE_NAME_INVALID", "err.machineNameInvalid");
  fs.mkdirSync(tenseiHome(), { recursive: true });
  // 저장소를 다시 설정해도 자동 백업 간격과 메시지 언어는 그대로 둔다.
  const prev = readConfigFile() ?? {};
  const kept = prev.interval;
  const keptAt = validInterval(kept) && isStamp(prev.intervalAt) ? prev.intervalAt : null;
  const lang = normalizeLang(prev.lang);
  const cfg = { machine, backend, ...(store ? { store: path.resolve(store) } : {}), ...(repo ? { repo } : {}), ...(host ? { host } : {}), ...(validInterval(kept) ? { interval: kept } : {}), ...(keptAt ? { intervalAt: keptAt } : {}), ...(lang ? { lang } : {}) };
  fs.writeFileSync(configPath(), JSON.stringify(cfg, null, 2));
  if (key) {
    // 다른 키로 바꾸면 (저장소 바꾸기, 다른 키로 연결) 예전 키를 덮어쓰지 않고 옆으로 치운다 (지우지 않는다).
    // 예전 저장소의 기록을 다시 읽어야 할 때 쓸 수 있게 남긴다.
    const old = readSecret(keyPath());
    if (old && old !== key) fs.renameSync(keyPath(), `${keyPath()}.unused-${Date.now()}`);
    writeSecret(keyPath(), key);
  }
  // 암호화 없이 쓰는 저장소로 바꿨다면, 남아 있던 키가 다시 쓰이지 않게 옆으로 치운다 (지우지 않는다).
  else if (fs.existsSync(keyPath())) fs.renameSync(keyPath(), `${keyPath()}.unused-${Date.now()}`);
  return cfg;
}

// 저장소 경로와 파일 경로에 들어가는 값은 형식을 확인한다 (경로 탈출 방지).
// what: "session" (세션 ID) | "machine" (컴퓨터 이름)
export function checkName(v, what) {
  if (!isStoreName(v)) {
    throw what === "session" ? coded("SESSION_ID_INVALID", "err.sessionIdInvalidValue", undefined, { value: v }) : coded("MACHINE_NAME_INVALID", "err.machineNameInvalidValue", undefined, { value: v });
  }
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

export const isName = isStoreName;
