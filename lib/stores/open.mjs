// 설정에 맞는 저장소 어댑터 열기
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import { coded } from "../errors.mjs";
import { folderStore } from "./folder.mjs";
import { githubStore } from "./github.mjs";
import { gitlabStore } from "./gitlab.mjs";

// opts.patient: 요청 한도에 걸리면 기다렸다가 다시 보낸다 ({ onWait(ms) } 로 기다리는 걸 알릴 수 있다). 키 교체처럼 오래 걸려도 되는 작업에만 쓴다.
/**
 * @param {import("../types.mjs").StoreConfig} cfg
 * @param {import("../types.mjs").OpenStoreOptions} [opts]
 * @returns {import("../types.mjs").Store}
 */
export function openStore(cfg, opts = {}) {
  switch (cfg.backend) {
    case "github":
      return githubStore({ ...cfg, patient: opts.patient });
    case "gitlab":
      return gitlabStore({ ...cfg, patient: opts.patient });
    case "folder":
      if (!cfg.store) throw coded("NOT_CONFIGURED", "err.folderPathMissing");
      return folderStore(cfg);
    default:
      throw coded("NOT_CONFIGURED", "err.storeNotConfigured");
  }
}
