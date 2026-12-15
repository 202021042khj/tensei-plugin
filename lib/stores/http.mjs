// GitHub·GitLab 이 함께 쓰는 HTTP 요청 (다시 보내기, 요청 한도)
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import { coded, withMsg } from "../errors.mjs";

// ---------- 공통 HTTP ----------

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 요청 한도(rate limit)에 걸린 응답이면 기다릴 시간(ms)을, 아니면 null 을 돌려준다.
// GitHub 은 403/429 에 retry-after 또는 x-ratelimit-* 헤더나 "rate limit" 메시지로, GitLab 은 429 로 알려 준다.
async function rateLimitWait(r) {
  if (r.status !== 403 && r.status !== 429) return null;
  const after = Number(r.headers.get("retry-after"));
  if (after > 0) return after * 1000;
  const reset = Number(r.headers.get("x-ratelimit-reset") || r.headers.get("ratelimit-reset"));
  if (r.headers.get("x-ratelimit-remaining") === "0" || r.headers.get("ratelimit-remaining") === "0") {
    return reset ? Math.max(1000, reset * 1000 - Date.now() + 1000) : 60000;
  }
  if (r.status === 429) return 60000;
  let body = "";
  try {
    body = await r.clone().text();
  } catch {
    /* 무시 */
  }
  return /rate limit/i.test(body) ? 60000 : null;
}

export class RateLimitError extends Error {
  // what: 하던 일의 문구 열쇠 (op.*)
  constructor(what, waitMs) {
    super();
    const minutes = Math.max(1, Math.ceil(waitMs / 60000));
    withMsg(this, "err.rateLimit", { op: what, minutes });
    this.code = "RATE_LIMIT";
    this.params = { minutes };
    // 저장소가 알려 준 기다릴 시간. 백그라운드 업로드는 이만큼 이 PC의 업로드를 모두 쉬었다가 다시 한다.
    this.waitMs = waitMs;
  }
}

// patient: 키 교체·백그라운드 업로드처럼 오래 걸려도 되는 작업. 요청 한도에 걸리면 알려 준 시간만큼 기다렸다가 다시 보낸다.
//   { onWait(ms), maxWait } — maxWait(기본 15분)보다 오래 기다려야 하면 기다리지 않고 RateLimitError 로 알린다.
// 그 밖에는 기다리지 않고 '요청 한도' 오류로 알린다 (권한 오류로 잘못 알리지 않는다).
const MAX_WAIT = 15 * 60 * 1000;

export async function http(url, opts, what, patient = null) {
  for (let attempt = 0; ; attempt++) {
    let r;
    try {
      r = await fetch(url, opts);
    } catch (e) {
      throw networkError(e, url, what);
    }
    // 서버의 일시 오류(502·503·504)는 잠깐 쉬었다가 다시 보낸다 (1초, 3초, 9초). 같은 내용을 다시 보내도 결과가 같은 요청들이다
    // (blob·트리·커밋은 내용이 같으면 같은 sha, 브랜치 옮기기는 fast-forward 만).
    if ([502, 503, 504].includes(r.status) && attempt < 3) {
      await sleep(1000 * 3 ** attempt);
      continue;
    }
    const wait = await rateLimitWait(r);
    if (wait === null) return r;
    if (!patient || attempt >= 6 || wait > (patient.maxWait ?? MAX_WAIT)) throw new RateLimitError(what, wait);
    patient.onWait?.(wait);
    await sleep(wait);
  }
}

// 네트워크 오류: 원인 코드에 맞는 안내를 붙인다.
//   사내 CA·자체 서명 인증서 → NODE_EXTRA_CA_CERTS, 주소를 못 찾음·연결 거부 → --host 철자와 VPN, 시간 초과 → "timeout".
const TLS_CODES = new Set(["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT", "CERT_HAS_EXPIRED", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "ERR_TLS_CERT_ALTNAME_INVALID"]);

const HOST_CODES = new Set(["ENOTFOUND", "ECONNREFUSED", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"]);

export function networkError(e, url, what) {
  const timeout = e?.name === "TimeoutError" || e?.cause?.name === "TimeoutError" || e?.cause?.code === "UND_ERR_CONNECT_TIMEOUT";
  const detail = timeout ? "timeout" : (e?.cause?.code ?? e?.cause?.errors?.find((x) => x?.code)?.code ?? e?.message);
  let host = "";
  try {
    host = new URL(url).host;
  } catch {
    /* 무시 */
  }
  const key = TLS_CODES.has(detail) ? "err.networkTls" : HOST_CODES.has(detail) || timeout ? "err.networkHost" : "err.network";
  return coded("NETWORK_ERROR", key, { detail }, { op: what, host });
}

// ctx: { source, host } — 어떤 토큰(환경 변수 이름·CLI, 값은 아님)을 어느 서버에 보냈는지. 401/403 문구에 붙인다.
// 401/403 의 응답 본문은 붙이지 않는다 (서버의 날 JSON 은 도움이 되지 않는다). 보호된 브랜치만 따로 알린다.
export async function failWith(r, what, ctx = {}) {
  return fail(r, what, ctx);
}

export async function fail(r, what, ctx = {}) {
  let body = "";
  try {
    body = (await r.text()).slice(0, 200);
  } catch {
    /* 무시 */
  }
  if (r.status === 403 && /protected branch|not allowed to push/i.test(body)) throw coded("BRANCH_PROTECTED", "err.branchProtected", { status: r.status }, { op: what });
  if (r.status === 401 || r.status === 403) {
    const params = { status: r.status, ...(ctx.source ? { source: ctx.source } : {}), ...(ctx.host ? { host: ctx.host } : {}) };
    throw coded("AUTH_FAILED", "err.auth", params, { op: what });
  }
  throw coded("HTTP_ERROR", "err.http", { status: r.status }, { op: what, body });
}
