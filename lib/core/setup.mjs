// 연결 코드와 저장소 설정 (CLI 와 대시보드가 함께 쓴다)
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import os from "node:os";
import path from "node:path";
import { checkHost, isDefaultGitlabHost, openStore } from "../stores.mjs";
import { isStoreName } from "../local.mjs";
import { coded } from "../errors.mjs";
import { t as tx } from "../i18n.mjs";
import { COMMIT_MESSAGE, isRemote, loadConfig, newKey, saveConfig } from "./config.mjs";
import { at, indexRel } from "./format.mjs";
import { decrypt, keyOkKey, MARKER, newKeyId, proofOk, readMarker, writeMarker } from "./keys.mjs";
import { hasOwn } from "./records.mjs";
import { updateState } from "./state.mjs";
import { clearMachineGone, machineGone, readRenames, readTomb, renamesOp, tombOp } from "./tombstones.mjs";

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
  const { resolveRepo } = await import("../stores.mjs");
  const prev = loadConfig();
  const { link, join, machine, backend, passedKey, host } = checkSetupInput(opts, prev);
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
  if (backend === "folder" && made === "exists" && !marker && !all.length) await checkEmptyFolder(s, store, join, opts);

  const chosen = await chooseKey({ opts, link, freshKey, passedKey, key, marker, all, others, who, backend, repo, host, store, s });
  key = chosen.key;
  const { plain, createdKey } = chosen;
  // 키 표식이 없으면 만든다 (새 저장소, 또는 0.1 에서 쓰던 저장소). 위에서 키를 확인한 뒤라 안전하다.
  const wroteMarker = !!(key && !marker);
  if (wroteMarker) await writeMarker(s, key, newKeyId(), "");
  try {
    return await finishSetup({ s, made, marker, backend, key, machine, store, repo, host, createdKey, plain, others });
  } catch (e) {
    // 새로 만든 키의 표식을 썼는데 그 뒤에 실패했다 (이 PC에 키를 저장하기 전): 표식을 지운다.
    // 남겨 두면 그 키는 어느 PC에도 없어, 다시 init 하면 '연결 코드가 필요합니다'에서 막힌다.
    if (wroteMarker && createdKey) await s.remove(MARKER, COMMIT_MESSAGE).catch(() => {});
    throw e;
  }
}

// 입력 확인: 연결 코드를 풀고, PC 이름·저장소 종류·암호화·키·GitLab 서버 주소가 맞는지 본다.
function checkSetupInput(opts, prev) {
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
  return { link, join, machine, backend, passedKey, host };
}

// 표식도 PC 기록도 없는 폴더 저장소: 연결이면 아직 동기화되지 않은 빈 폴더, 새로 만들기면 상관없는 파일이 있는 폴더인지 본다.
async function checkEmptyFolder(s, store, join, opts) {
  // 연결: 동기화가 아직 내용을 받지 않은 빈 폴더다. 여기에 새 키·표식을 쓰면 동기화가 따라잡은 뒤 원래 저장소와 엇갈린다.
  if (join) throw coded("FOLDER_EMPTY_ON_JOIN", "err.folderEmptyOnJoin", { path: store });
  // 새로 만들기: tensei 와 상관없는 파일이 있는 폴더(동기화 폴더 맨 위 등)에 조용히 파일을 늘어놓지 않는다.
  const stray = (await s.list("")).filter((n) => !IGNORED_TOP.has(n.toLowerCase()) && !n.startsWith("."));
  if (stray.length && !opts.allowNonEmpty) throw coded("FOLDER_NOT_EMPTY", "err.folderNotEmpty", { path: store, suggest: path.join(store, "tensei") });
}

// 키 정하기: 표식(또는 0.1 기록)으로 키를 확인하고, 비어 있는 저장소면 새 키를 만든다.
// 반환: { key, plain(암호화 없이 쓰는 폴더인지), createdKey(새로 만든 키인지) }
async function chooseKey({ opts, link, freshKey, passedKey, key, marker, all, others, who, backend, repo, host, store, s }) {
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
  return { key, plain, createdKey };
}

// 마무리: 지운 PC·예전 이름 기록을 정리하고, 설정을 저장하고, 결과를 만든다.
async function finishSetup({ s, made, marker, backend, key, machine, store, repo, host, createdKey, plain, others }) {
  const rejoined = made === "exists" ? await clearRejoinRecords(s, marker, backend, key, machine) : false;
  const cfg = saveConfig({ machine, backend, store, repo, host }, key);
  if (key) {
    updateState((st) => {
      delete st[keyOkKey(s)];
    });
  }
  clearMachineGone(s, machine, { resetUploads: rejoined });
  return { machine: cfg.machine, backend, label: s.label, created: made === "created", encrypted: !!key, createdKey, plainStore: plain, otherMachines: others, ...(rejoined ? { rejoined: true } : {}) };
}

// 저장소에서 지운 PC 이름으로 다시 연결하면 (사용자가 직접 고른 이름이다) 삭제 기록에서 그 PC를 빼고 다시 쓴다.
// 그 PC가 예전에 올린 기록(조각 해시)은 저장소에 없으니, 다음 백업은 처음부터 다 올린다.
// 다른 PC의 예전 이름(이름을 바꾼 기록)으로 연결해도 마찬가지로 그 기록을 뺀다. 그러지 않으면 이 PC가 바로 그 PC의 새 이름으로 바뀐다.
// 반환: 지운 PC를 되살렸는지 (rejoined)
async function clearRejoinRecords(s, marker, backend, key, machine) {
  let rejoined = false;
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
  return rejoined;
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
