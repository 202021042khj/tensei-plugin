// 토큰 찾기·확인·바꾸기와 GitLab 호스트
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import os from "node:os";
import { execFileSync } from "node:child_process";
import { coded } from "../errors.mjs";
import { isPlainObject, ownEntries, readJson, writeJson } from "../local.mjs";
import { DEFAULT_GITLAB_HOST, githubApi, gitlabApi, tokensPath } from "../env.mjs";
import { fail, http } from "./http.mjs";

// 토큰 찾는 순서. 맨 앞의 TENSEI_* 는 세션 저장소 하나에만 권한이 있는 tensei 전용 토큰을 위한 것이다.
// gh/glab 로그인 토큰은 계정의 모든 저장소에 접근할 수 있으므로 마지막에 쓴다.
const TOKENS = {
  github: {
    env: ["TENSEI_GITHUB_TOKEN", "GITHUB_TOKEN", "GH_TOKEN"],
    cli: ["gh", ["auth", "token"]],
    hint: "err.githubTokenMissing",
    hintLogin: "err.githubCliNotLoggedIn",
  },
  gitlab: {
    env: ["TENSEI_GITLAB_TOKEN", "GITLAB_TOKEN"],
    // gitlab.com 의 토큰만 (glab 의 기본 서버가 회사 서버여도 그 토큰을 gitlab.com 에 보내지 않게)
    cli: ["glab", ["auth", "token", "--hostname", "gitlab.com"]],
    hint: "err.gitlabTokenMissing",
    hintLogin: "err.gitlabCliNotLoggedIn",
  },
};

// GitLab 서버 주소: 호스트 이름[:포트] 만 받는다. '@', '/', '?', '#' 등이 섞이면 토큰이 엉뚱한 서버로 갈 수 있다
// (예: "gitlab.com@evil.example" 은 evil.example 로 간다).
export { DEFAULT_GITLAB_HOST };

export function checkHost(host) {
  if (host === undefined || host === null || host === "") return undefined;
  if (typeof host !== "string" || !/^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?(?::\d{1,5})?$/i.test(host)) {
    throw coded("GITLAB_HOST_INVALID", "err.gitlabHostInvalid", { host: String(host).slice(0, 80) });
  }
  return host.toLowerCase();
}

const bareHost = (v) =>
  String(v ?? "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .toLowerCase();

export const isDefaultGitlabHost = (host) => !host || bareHost(host) === DEFAULT_GITLAB_HOST;

// 사람이 적은 서버 주소(https://, 끝의 / 포함)를 호스트 이름으로. 잘못된 주소면 GITLAB_HOST_INVALID.
export const normalizeHost = (v) => checkHost(bareHost(v) || undefined);

// gh/glab 실행. 테스트가 '설치 안 됨'·'로그인 안 됨'을 흉내 낼 수 있게 한 곳에 둔다.
export const tokenCli = {
  run: (cli, args, opts) => execFileSync(cli, args, opts),
};

// 토큰이 없어서 난 오류인지 (CLI 의 init·join 이 그 자리에서 토큰을 물어볼지 정할 때 쓴다).
export const TOKEN_MISSING_CODES = new Set(["TOKEN_MISSING", "TOKEN_CLI_NOT_LOGGED_IN", "GITLAB_TOKEN_MISSING"]);

// 반환: { token, source }. source 는 토큰을 어디서 얻었는지(환경 변수 이름 또는 CLI)일 뿐 토큰 값이 아니다.
// host: GitLab 서버. gitlab.com 이 아니면 그 서버용이라고 분명한 토큰만 쓴다:
//   TENSEI_GITLAB_TOKEN, 또는 GITLAB_HOST 가 그 서버일 때의 GITLAB_TOKEN. glab 로그인 토큰은 gitlab.com 에만 쓴다.
//   다른 사람이 준 연결 코드가 낯선 서버를 가리켜도 gitlab.com 토큰을 그쪽으로 보내지 않게 하려는 것이다.
// 대시보드에서 저장한 토큰(~/.tensei/tokens.json)이 있으면 그것이 먼저다 (source "tensei"). 저장소 종류와 서버마다 따로 둔다.
export function findToken(backend, host) {
  const t = TOKENS[backend];
  const saved = savedToken(backend, host);
  if (saved) return { token: saved, source: SAVED_SOURCE };
  const foreign = backend === "gitlab" && !isDefaultGitlabHost(host);
  const target = backend === "gitlab" ? (foreign ? bareHost(host) : DEFAULT_GITLAB_HOST) : null;
  for (const n of t.env) {
    if (!process.env[n]) continue;
    // GITLAB_TOKEN 은 GITLAB_HOST 의 서버용이다 (glab 과 같은 규칙). GITLAB_HOST 가 다른 서버면 그 토큰을 보내지 않는다.
    if (n === "GITLAB_TOKEN" && (foreign || process.env.GITLAB_HOST) && bareHost(process.env.GITLAB_HOST || DEFAULT_GITLAB_HOST) !== target) continue;
    return { token: process.env[n], source: n };
  }
  if (foreign) throw coded("GITLAB_TOKEN_MISSING", "err.gitlabTokenMissingHost", { backend, host });
  const [cli, args] = t.cli;
  // cli: "missing" (설치 안 됨) | "notLoggedIn" (설치는 됐지만 로그인 안 됨·실패)
  let state = "notLoggedIn";
  try {
    // Windows 는 실행 파일을 PATH 보다 현재 폴더에서 먼저 찾는다. 받아 둔 저장소 안에서 tensei 를 실행해도
    // 그 안에 놓인 gh.exe·glab.exe 가 실행되지 않게, 현재 폴더 검색을 끄고 홈 폴더에서 실행한다.
    const token = String(
      tokenCli.run(cli, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 10000,
        cwd: os.homedir(),
        env: { ...process.env, NoDefaultCurrentDirectoryInExePath: "1" },
      }) ?? "",
    ).trim();
    if (token) return { token, source: `${cli} ${args.join(" ")}` };
  } catch (e) {
    if (e?.code === "ENOENT") state = "missing";
  }
  const params = { backend, cli: state, ...(backend === "gitlab" ? { host: DEFAULT_GITLAB_HOST } : {}) };
  if (state === "missing") throw coded("TOKEN_MISSING", t.hint, params);
  throw coded("TOKEN_CLI_NOT_LOGGED_IN", t.hintLogin, params);
}

// 상태 화면용: 토큰을 어디서 얻는지만 알려 준다 (토큰 값은 돌려주지 않는다).
// dedicated: tensei 전용 토큰(TENSEI_* 변수, 또는 대시보드에서 저장한 것)인지. 아니면 계정 전체 권한일 수 있다.
// saved: 대시보드에서 저장한 토큰을 쓰는지. last4: 쓰는 토큰의 끝 4글자 (어느 토큰인지 알아보는 용도. 짧은 토큰은 null).
export function tokenSource(backend, host) {
  if (!TOKENS[backend]) return null;
  try {
    const { token, source } = findToken(backend, host);
    const saved = source === SAVED_SOURCE;
    return { source, dedicated: saved || source.startsWith("TENSEI_"), saved, last4: lastFour(token) };
  } catch {
    return { source: null, dedicated: false, saved: false, last4: null };
  }
}

// ---------- 대시보드에서 바꾼 토큰 (~/.tensei/tokens.json) ----------
//
// { "github": { token, savedAt }, "gitlab:gitlab.com": {...}, "gitlab:<서버>": {...} }
// 키 파일(~/.tensei/key)처럼 0o600 으로 쓴다. 이 파일 말고는 토큰을 어디에도 쓰지 않고, 로그·응답·오류 문구에도 넣지 않는다.
// 환경 변수와 gh/glab 로그인보다 먼저 쓴다 (대시보드에서 바꾼 것이 바로 적용되어야 한다).

export const SAVED_SOURCE = "tensei";

const lastFour = (token) => (typeof token === "string" && token.length >= 8 ? token.slice(-4) : null);

// GitHub 은 github.com 하나. GitLab 은 서버마다 (gitlab.com 과 회사 서버의 토큰이 섞이지 않게).
export function tokenKey(backend, host) {
  if (backend !== "gitlab") return backend;
  return `gitlab:${isDefaultGitlabHost(host) ? DEFAULT_GITLAB_HOST : bareHost(host)}`;
}

function savedTokens() {
  return cleanTokens(readJson(tokensPath(), null));
}

// tokens.json 에서 읽은 값을 확인한다. 객체가 아니면 빈 목록. 토큰이 TOKEN_FORMAT 에 맞는 항목만 남긴다
// (형식이 틀린 토큰은 헤더에 넣지 않는다). savedAt 은 문자열일 때만.
/** @returns {Record<string, { token: string, savedAt?: string }>} */
export function cleanTokens(o) {
  /** @type {ReturnType<typeof cleanTokens>} */
  const all = {};
  for (const [k, e] of ownEntries(o)) {
    if (isPlainObject(e) && typeof e.token === "string" && TOKEN_FORMAT.test(e.token)) all[k] = { token: e.token, ...(typeof e.savedAt === "string" ? { savedAt: e.savedAt } : {}) };
  }
  return all;
}

function savedToken(backend, host) {
  return savedTokens()[tokenKey(backend, host)]?.token ?? null;
}

// 헤더에 그대로 들어가므로 보이는 ASCII 만 (줄바꿈이 섞이면 fetch 의 오류 문구에 값이 실린다). 8~1024 글자.
const TOKEN_FORMAT = /^[\x21-\x7e]{8,1024}$/;

const FORGE_NAME = { github: "GitHub", gitlab: "GitLab" };

// 토큰으로 GET /user (누구의 토큰인지). 401/403 이면 TOKEN_INVALID. 요청 한도·네트워크 오류는 그대로 던진다.
async function whoAmI(backend, host, token) {
  const r =
    backend === "github"
      ? await http(`${githubApi()}/user`, { headers: githubHeaders(token), signal: AbortSignal.timeout(15000) }, "op.githubUser")
      : await http(`${gitlabApi(host)}/user`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabUser");
  if (r.status === 401 || r.status === 403) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
  if (!r.ok) await fail(r, backend === "github" ? "op.githubUser" : "op.gitlabUser");
  return r.json();
}

// 설정한 저장소에 쓸 수 있는 토큰인지. 읽기만 되는 토큰으로 바꾸면 그다음 백업부터 모두 실패하므로 저장하기 전에 막는다.
//   GitHub: GET /repos/{repo} 의 permissions.push. 저장소가 안 보이면(404) 쓸 수 없는 것이다.
//   GitLab: GET /projects/{repo} 의 권한 수준이 Developer(30) 이상이고, 토큰 범위(scope)에 api 가 있어야 한다
//     (파일 쓰기 API 가 api 범위를 요구한다). 범위를 알려 주지 않는 서버(오래된 GitLab)는 권한 수준만 본다.
const noWrite = (backend, repo) => coded("TOKEN_NO_WRITE", "err.tokenNoWrite", { backend, repo });

export async function checkWrite(backend, host, repo, token) {
  if (backend === "github") {
    const r = await http(`${githubApi()}/repos/${repo}`, { headers: githubHeaders(token), signal: AbortSignal.timeout(15000) }, "op.githubRepo");
    if (r.status === 401) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
    if (r.status === 403 || r.status === 404) throw noWrite(backend, repo);
    if (!r.ok) await fail(r, "op.githubRepo");
    if ((await r.json())?.permissions?.push !== true) throw noWrite(backend, repo);
    return;
  }
  const api = gitlabApi(host);
  const r = await http(`${api}/projects/${encodeURIComponent(repo)}`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabProject");
  if (r.status === 401) throw coded("TOKEN_INVALID", "err.tokenInvalid", { backend, status: r.status }, { forge: FORGE_NAME[backend] });
  if (r.status === 403 || r.status === 404) throw noWrite(backend, repo);
  if (!r.ok) await fail(r, "op.gitlabProject");
  const perm = (await r.json())?.permissions ?? {};
  const level = Math.max(Number(perm.project_access?.access_level) || 0, Number(perm.group_access?.access_level) || 0);
  if (level < 30) throw noWrite(backend, repo);
  const s = await http(`${api}/personal_access_tokens/self`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(15000) }, "op.gitlabProject");
  if (!s.ok) return;
  const scopes = (await s.json())?.scopes;
  if (Array.isArray(scopes) && !scopes.includes("api")) throw noWrite(backend, repo);
}

// 대시보드의 '토큰 바꾸기' { backend, token, host? }.
// 토큰을 GitHub/GitLab 에 확인하고(누구인지), 설정한 저장소와 같은 곳의 토큰이면 그 저장소에 쓸 수 있는지도 본 뒤 저장한다.
// 확인에 실패하면 아무것도 저장하지 않는다 (쓰던 토큰이 그대로 남는다).
// 반환: { user: GET /user 응답, same: 설정한 저장소의 토큰인지, token: { source, dedicated, saved, last4 } }
export async function changeToken(cfg, body) {
  const backend = body?.backend;
  if (backend !== "github" && backend !== "gitlab") throw coded("BACKEND_INVALID", "err.tokenBackendInvalid");
  if (typeof body.token !== "string" || !body.token.trim()) throw coded("TOKEN_EMPTY", "err.tokenEmpty");
  const token = body.token.trim();
  if (!TOKEN_FORMAT.test(token)) throw coded("TOKEN_INVALID", "err.tokenMalformed", { backend, status: null });
  // GitHub 은 github.com 만 쓴다 (host 는 보지 않는다). GitLab 서버 주소는 다른 곳과 같은 규칙으로 확인한다.
  const host = backend === "gitlab" ? checkHost(body.host) : undefined;
  const user = await whoAmI(backend, host, token);
  const same = backend === cfg?.backend && tokenKey(backend, host) === tokenKey(cfg.backend, cfg.host);
  if (same && cfg.repo) await checkWrite(backend, host, cfg.repo, token);
  const all = savedTokens();
  all[tokenKey(backend, host)] = { token, savedAt: new Date().toISOString() };
  writeJson(tokensPath(), all, { mode: 0o600 });
  return { user, same, token: { source: SAVED_SOURCE, dedicated: true, saved: true, last4: lastFour(token) } };
}

const githubHeaders = (token) => ({ Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "tensei" });
