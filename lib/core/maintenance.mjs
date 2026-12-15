// 큰 세션·자동 백업에서 빼기, 저장소 크기와 이력 정리
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import fs from "node:fs";
import { openStore } from "../stores.mjs";
import { lockHolder, log, readJson, withLock, WORKER_LOCK, writeJson } from "../local.mjs";
import { coded } from "../errors.mjs";
import { excludedPath, largeBytes, tenseiHome } from "../env.mjs";
import { t as tx } from "../i18n.mjs";
import { checkName, COMMIT_MESSAGE } from "./config.mjs";
import { loadState, stateKey } from "./state.mjs";

// ---------- 큰 세션과 자동 백업에서 빼기 ----------
//
// 처음 올리는 세션이 크면(기본 50MB 이상) 올리는 데 오래 걸린다. 훅·대시보드가 미리 알리고,
// 사용자가 그 세션을 자동 백업에서 뺄 수 있다. 뺀 세션은 자동 백업(훅·세션 끝·간격)이 올리지 않는다.
// 직접 올리기(대시보드의 세션 올리기, `tensei upload <ID>`, /tensei:upload)는 그대로 된다. 이 PC에만 적는다.

// 큰 세션의 기준(바이트)은 largeBytes() (lib/env.mjs, TENSEI_LARGE_BYTES) 로 부를 때마다 읽는다.
// LARGE_BYTES 는 바깥에 보이는 예전 이름이라 남긴다: 이 파일을 불러올 때의 값이다.
export { largeBytes };
export const LARGE_BYTES = largeBytes();

export function excludedIds() {
  const j = readJson(excludedPath(), null);
  return new Set(Array.isArray(j?.sessions) ? j.sessions.filter((v) => typeof v === "string") : []);
}

export const isExcluded = (sessionId) => excludedIds().has(sessionId);

// 반환: { sessionId, excluded }
export function setExcluded(sessionId, excluded) {
  checkName(sessionId, "session");
  const ids = excludedIds();
  if (excluded) ids.add(sessionId);
  else ids.delete(sessionId);
  fs.mkdirSync(tenseiHome(), { recursive: true });
  writeJson(excludedPath(), { sessions: [...ids].sort() });
  return { sessionId, excluded: !!excluded };
}

// 이 세션을 지금 저장소에 아직 올린 적이 없는지 (로컬 상태 기준. 저장소를 읽지 않는다)
export function neverUploaded(cfg, sessionId) {
  const s = loadState()[stateKey(cfg, openStore(cfg), sessionId)];
  return !s || !!s.deleted;
}

// ---------- 저장소 크기와 이력 정리 ----------

const GB = 1024 * 1024 * 1024;

// 저장소 종류마다 권장 크기(limit)와 알릴 크기(warnAt). GitHub 은 저장소를 1GB 아래로 두기를 권하고,
// GitLab(gitlab.com 무료)은 프로젝트마다 10GB 까지다. 폴더는 정해진 한도가 없다.
const SIZE_LIMITS = { github: { limit: 1 * GB, warnAt: 0.8 * GB }, gitlab: { limit: 10 * GB, warnAt: 8 * GB } };

// 반환: { kind, label, bytes, limit, warnAt, warn, compactable }
export async function storeSize(cfg) {
  const store = openStore(cfg);
  const bytes = (await store.size?.()) ?? null;
  const lim = SIZE_LIMITS[store.kind] ?? { limit: null, warnAt: null };
  return { kind: store.kind, label: store.label, bytes, limit: lim.limit, warnAt: lim.warnAt, warn: bytes != null && lim.warnAt != null && bytes >= lim.warnAt, compactable: typeof store.squash === "function" };
}

// 이력 정리 (GitHub 만): 저장소 이력을 지금 파일들을 담은 커밋 하나로 바꾼다. 이 PC가 올리는 중이면 하지 않는다.
// 반환: { compacted, before, after }
export async function compactStore(cfg) {
  const store = openStore(cfg);
  if (typeof store.squash !== "function") throw coded("COMPACT_UNSUPPORTED", "err.compactUnsupported", { kind: store.kind });
  if (lockHolder(WORKER_LOCK)) throw coded("UPLOAD_BUSY", "err.uploadBusy");
  return withLock(
    WORKER_LOCK,
    async () => {
      const r = await store.squash(COMMIT_MESSAGE);
      log(r.compacted ? tx("log.compacted", { before: r.before, after: r.after, store: store.label }) : tx("log.compactNothing", { store: store.label }));
      return r;
    },
    { wait: 0, busyKey: "err.uploadBusy", busyCode: "UPLOAD_BUSY" },
  );
}
