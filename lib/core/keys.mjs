// 암호화와 키 표식
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import crypto from "node:crypto";
import { openStore } from "../stores.mjs";
import { keyPath, keyPendingPath, keyPrevPath, tenseiHome } from "../env.mjs";
import { coded, withMsg } from "../errors.mjs";
import { COMMIT_MESSAGE } from "./config.mjs";
import { loadState, updateState } from "./state.mjs";

// 키 파일 경로(key, key.pending, key.prev)는 lib/env.mjs 의 keyPath()·keyPendingPath()·keyPrevPath() 로 부를 때마다 읽는다.

export const MARKER = "tensei-key.json";

export function writeSecret(file, value) {
  fs.mkdirSync(tenseiHome(), { recursive: true });
  fs.writeFileSync(file, value, { mode: 0o600 });
}

// ---------- 암호화 ----------

const MAGIC = Buffer.from("TNS1");

export function encrypt(buf, pass) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, c.getAuthTag(), body]);
}

export function decrypt(buf, pass) {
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
export function encName(cfg, k) {
  return cfg.key ? `${k}.enc` : k;
}

// 실제로 읽은 파일 이름(name)도 돌려준다. 키를 바꾼 뒤 예전 파일을 지울 때 쓴다.
// 키가 있으면 암호문(.enc)만 읽는다. 0.1 도 키가 있으면 늘 .enc 로 썼으므로 예전 기록은 그대로 읽힌다.
// 평문 인덱스·조각을 받아 주면, 키 없이 저장소에 쓸 수만 있는 사람(새어 나간 토큰, 동기화 폴더를 보는 기기)이
// .enc 를 지우고 평문을 넣어 가짜 대화를 이어받게 할 수 있다 (이어받은 뒤에는 진짜 키로 다시 암호화돼 구분할 수 없다).
// 키가 없는 PC(암호화 없이 쓰는 폴더)는 평문을 읽고, .enc 가 있으면 키가 없다고 알린다.
// raw: 저장소에 있는 그대로의 바이트 (암호문). 그 사이 다른 PC가 바꿨는지 견줄 때 쓴다.
export async function getFileNamed(cfg, store, k) {
  const enc = await store.read(`${k}.enc`);
  if (enc) return { buf: decrypt(enc, cfg.key), name: `${k}.enc`, raw: enc };
  if (cfg.key) return null;
  const plain = await store.read(k);
  return plain ? { buf: plain, name: k, raw: plain } : null;
}

export async function getFile(cfg, store, k) {
  return (await getFileNamed(cfg, store, k))?.buf ?? null;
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

export async function readMarker(store) {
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

export function proofOk(marker, key) {
  if (!key) return false;
  try {
    return decrypt(Buffer.from(marker.proof, "base64"), key).toString("utf8") === `tensei-key:${marker.keyId}`;
  } catch {
    return false;
  }
}

export async function writeMarker(store, key, keyId, root) {
  const proof = encrypt(Buffer.from(`tensei-key:${keyId}`), key).toString("base64");
  await store.write(MARKER, Buffer.from(JSON.stringify({ v: 1, keyId, root, proof }, null, 2)), COMMIT_MESSAGE);
}

export const newKeyId = () => crypto.randomBytes(8).toString("hex");

// 로컬 캐시에만 쓰는 키 지문. 저장소에는 올리지 않는다.
export const localFingerprint = (key) => crypto.createHash("sha256").update(`tensei-local:${key}`).digest("hex").slice(0, 16);

export const keyOkKey = (store) => `keyok:${store.kind}:${store.label}`;

export function readSecret(file) {
  try {
    return fs.readFileSync(file, "utf8").trim() || null;
  } catch {
    return null;
  }
}

// key.pending 을 이 PC의 키로 옮긴다. 예전 키는 key.prev 로 남긴다.
export function promotePendingKey(newK) {
  if (fs.existsSync(keyPath())) fs.copyFileSync(keyPath(), keyPrevPath());
  writeSecret(keyPath(), newK);
  fs.rmSync(keyPendingPath(), { force: true });
}

// 저장소를 쓰기 전에 부른다. 이 PC의 키가 지금 키인지 확인하고, 파일이 있는 위치(root)를 돌려준다.
// 확인 결과는 로컬에 캐시해서, 같은 키·같은 표식이면 매번 복호화하지 않는다.
export async function keyContext(cfg, store) {
  const marker = await readMarker(store);
  if (!marker) return { root: "", keyId: null }; // 0.1 에서 만든 저장소, 또는 암호화 없는 폴더
  if (!cfg.key) throw new KeyChangedError("help.noKey", { reason: "no-key" });
  if (loadState()[keyOkKey(store)] !== `${marker.keyId}:${localFingerprint(cfg.key)}`) {
    if (!proofOk(marker, cfg.key)) {
      // 이 PC에서 키를 바꾸다 표식만 바꾸고 끊긴 경우: 새 키가 key.pending 에 있으면 마저 옮긴다.
      const pending = readSecret(keyPendingPath());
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
export async function open(cfg, opts) {
  const store = openStore(cfg, opts);
  const { root, keyId } = await keyContext(cfg, store);
  return { store, root, keyId };
}

// 올리는 사이 키 표식이 바뀌지 않았는지. 바뀌었으면 예전 키·예전 위치로 쓰지 않는다.
export async function assertSameKey(store, root, keyId) {
  const m = await readMarker(store);
  if ((m?.keyId ?? null) !== (keyId ?? null) || (m?.root ?? "") !== root) throw new KeyChangedError();
}
