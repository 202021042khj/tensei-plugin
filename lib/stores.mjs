// 저장소 어댑터. 모두 같은 모양을 가진다:
//   read(key) → Buffer | null      write(key, buf, message)      remove(key)
//   list(dir) → 바로 아래 이름들    ensure({ create }) → "exists" | "created" (create:false 면 없을 때 오류)
//   listAll(prefix) → prefix 아래 모든 파일의 전체 경로 (하위 폴더까지, 개수 제한 없이)
//   batch({ message, onLanded, onCommit }) → 여러 파일 쓰기·지우기를 커밋으로 묶는다 (아래 '묶어 쓰기')
//   size() → 저장소 크기(바이트). 저장소가 알려 주지 않으면 null
//   squash(message) → (GitHub 만) 이력을 지금 파일들을 담은 커밋 하나로 바꾼다. 아래 '이력 정리'
//   writeBatch(ops, message) → batch 를 한 번에 쓰는 줄임. ops: { path, buf } | { path, remove: true, known? }
//     GitHub·GitLab 은 커밋 하나로 보낸다. 파일마다 커밋하면 요청 한도(rate limit)에 금방 걸리고 이력이 불어난다.
// key 는 "machines/pcA/index.json" 같은 '/' 구분 경로다.
//
// 어댑터는 lib/stores/ 아래 파일로 나뉘어 있고, 이 파일은 바깥에 보이는 이름만 다시 내보낸다.

export { folderOps, folderStore } from "./stores/folder.mjs";
export { RateLimitError, networkError, fail } from "./stores/http.mjs";
export { DEFAULT_GITLAB_HOST, checkHost, isDefaultGitlabHost, normalizeHost, tokenCli, TOKEN_MISSING_CODES, findToken, tokenSource, SAVED_SOURCE, tokenKey, changeToken } from "./stores/tokens.mjs";
export { githubStore } from "./stores/github.mjs";
export { gitlabStore, resolveRepo } from "./stores/gitlab.mjs";
export { avatarOrigins, safeUrl, accountFrom, accountInfo } from "./stores/account.mjs";
export { openStore } from "./stores/open.mjs";
