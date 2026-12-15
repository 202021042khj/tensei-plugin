// 가짜 GitHub / GitLab API (test/mock-forge.mjs). 테스트 파일마다 따로 프로세스로 돌므로 프로세스마다 하나를 띄운다.
import { after } from "node:test";
import { startMockForge } from "../mock-forge.mjs";

/** @typedef {Awaited<ReturnType<typeof startMockForge>>} Forge */

/** @type {Promise<Forge> | null} */
let starting = null;
/** @type {Forge | null} */
let forge = null;

// 가짜 API 를 (이 프로세스에서 처음 부를 때만) 띄우고 돌려준다. 테스트 파일의 맨 위에서 부른다:
//   const forge = await useForge();
// 파일의 테스트가 모두 끝나면 닫는다. 맨 위 after 훅을 돌리지 않는 Node 18 에서도 프로세스가 끝나도록 서버를 unref 한다
// (테스트가 기다리는 동안은 자식 프로세스·타이머가 프로세스를 붙잡고 있다).
export function useForge() {
  if (!starting) {
    starting = startMockForge().then((f) => {
      f.server.unref();
      forge = f;
      return f;
    });
    after(async () => {
      if (forge) await forge.close();
    });
  }
  return starting;
}

// useForge 로 띄운 가짜 API. makeEnv·holdUploads·storeAccess 처럼 forge 가 필요한 도우미가 쓴다.
/** @returns {Forge} */
export function getForge() {
  if (!forge) throw new Error("가짜 GitHub/GitLab 이 없음: 테스트 파일 맨 위에서 await useForge() 를 먼저 부를 것");
  return forge;
}

// 업로드를 '올리는 중'에 붙잡아 둔다: 조각·묶음을 올리는 요청(본문 100KB 이상)을 풀어 줄 때까지 답하지 않는다.
// 시간에 기대지 않고, 그 사이에 지우기·이름 바꾸기를 끼워 넣을 수 있다. 돌려준 함수를 부르면 풀린다.
export function holdUploads() {
  const forge = getForge();
  let release;
  forge.limits.gate = { match: /git\/blobs$|repository\/commits$/, minBytes: 100 * 1024, open: new Promise((r) => (release = r)) };
  forge.stats.held = 0;
  return () => {
    forge.limits.gate = null;
    release();
  };
}
export const held = () => getForge().stats.held > 0;
