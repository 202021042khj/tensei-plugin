// 오류에 붙이는 고정 코드와 문구.
//
// coded(code, key, params, extra): message 는 문구 사전(lib/i18n.mjs, lib/messages/*)의 key 를 지금 언어로 만든 것이다.
// code(와 params)는 대시보드가 고른 언어(영어·한국어)의 사전에서 문구를 찾는 열쇠다.
// 로컬 서버(lib/ui-server.mjs)는 오류 응답에 { error: message, code, params } 를 함께 보낸다.
// extra 는 문구에만 쓰는 값이다 (대시보드로 가는 params 에는 넣지 않는다).
// e.msg = { key, params } 를 남겨, 나중에 다른 언어로 다시 만들 수 있게 한다 (예: 백그라운드 업로드의 오류를 다음 턴의 훅이 알릴 때).
// 코드는 한 번 정하면 바꾸지 않는다. 대시보드가 모르는 코드면 message 를 그대로 보여 준다.
import { t } from "./i18n.mjs";

/** @typedef {import("./types.mjs").TenseiError} TenseiError */

/**
 * @param {string} code
 * @param {string} key
 * @param {Record<string, any>} [params]
 * @param {Record<string, any>} [extra]
 * @returns {TenseiError}
 */
export function coded(code, key, params, extra) {
  const msgParams = { ...(params ?? {}), ...(extra ?? {}) };
  const e = /** @type {TenseiError} */ (new Error(t(key, msgParams)));
  e.code = code;
  if (params) e.params = params;
  e.msg = { key, params: msgParams };
  return e;
}

// 코드 없이 문구만 (대시보드는 message 를 그대로 보여 준다).
/**
 * @param {string} key
 * @param {Record<string, any>} [params]
 * @returns {TenseiError}
 */
export function msgError(key, params) {
  const e = /** @type {TenseiError} */ (new Error(t(key, params)));
  e.msg = { key, params: params ?? {} };
  return e;
}

// 이미 만든 오류에 문구 열쇠를 붙인다 (오류 클래스용).
/**
 * @template {Error} E
 * @param {E & TenseiError} e
 * @param {string} key
 * @param {Record<string, any>} [params]
 * @returns {E & TenseiError}
 */
export function withMsg(e, key, params) {
  e.message = t(key, params);
  e.msg = { key, params: params ?? {} };
  return e;
}
