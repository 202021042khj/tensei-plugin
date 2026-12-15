// 대시보드 상단바의 계정 (프로필 사진·이름)
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import { http } from "./http.mjs";
import { checkHost, DEFAULT_GITLAB_HOST, findToken } from "./tokens.mjs";
import { githubApi, gitlabApi } from "../env.mjs";

// ---------- 대시보드 상단바의 계정 (프로필 사진·이름) ----------

// 대시보드가 불러와도 되는 프로필 사진 주소의 출처. ui-server 의 CSP img-src 도 이 목록을 쓴다 (둘이 어긋나면 사진이 깨진다).
// GitLab 은 설정한 서버(사진은 그 서버의 /uploads)와 Gravatar(사진을 올리지 않은 사용자의 기본값).
export function avatarOrigins(backend, host) {
  if (backend === "github") return ["https://avatars.githubusercontent.com"];
  if (backend === "gitlab") return [gitlabSite(host), "https://secure.gravatar.com", "https://www.gravatar.com"];
  return [];
}

// GitLab 웹 주소 (프로필·사진이 있는 곳). API 주소와 같은 서버다 (TENSEI_GITLAB_API 로 바꾸면 그 서버, 저장소 이름표와 같다).
function gitlabSite(host) {
  let h = DEFAULT_GITLAB_HOST;
  try {
    h = checkHost(host) || DEFAULT_GITLAB_HOST;
  } catch {
    /* 잘못된 주소면 기본 서버 */
  }
  try {
    return `https://${new URL(gitlabApi(h)).host}`;
  } catch {
    return `https://${h}`;
  }
}

// https 이고 허용한 출처의 주소만 돌려준다. 아니면 null (대시보드는 사진 대신 첫 글자를 보여 준다).
export function safeUrl(value, origins) {
  if (typeof value !== "string" || value.length > 2048) return null;
  let u;
  try {
    u = new URL(value);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password) return null;
  return origins.includes(u.origin) ? u.href : null;
}

// 계정 응답(GitHub/GitLab GET /user)을 대시보드에 보낼 모양으로. 이메일 같은 다른 값은 옮기지 않는다.
// 반환: { backend, login, name, profileUrl, avatarUrl, source: "user" | "owner" }
export function accountFrom(cfg, u, source = "user") {
  const backend = cfg.backend;
  const site = backend === "gitlab" ? gitlabSite(cfg.host) : "https://github.com";
  const raw = backend === "github" ? u?.login : u?.username;
  const login = typeof raw === "string" && /^[\w.-]{1,100}$/.test(raw) ? raw : null;
  const profileUrl = safeUrl(backend === "github" ? u?.html_url : u?.web_url, [site]) ?? (login ? `${site}/${login}` : null);
  const name = typeof u?.name === "string" && u.name.trim() ? u.name.trim().slice(0, 100) : null;
  return { backend, login, name, profileUrl, avatarUrl: safeUrl(u?.avatar_url, avatarOrigins(backend, cfg.host)), source };
}

// 저장소의 계정. GET /user 는 세분화된(fine-grained) 토큰으로도 된다. 실패하면(권한·네트워크·토큰 없음)
// 저장소 주인(owner/name 의 owner)으로 대신한다: GitHub 은 사진 주소를 이름으로 만들 수 있고, GitLab 은 첫 글자만.
// 토큰은 설정한 GitHub/GitLab API 로만 보낸다. 사진은 대시보드(브라우저)가 허용한 출처에서 직접 받는다.
// 던지지 않는다. 대시보드는 이 값이 없어도 그대로 쓸 수 있어야 한다.
export async function accountInfo(cfg, { timeoutMs = 5000 } = {}) {
  if (cfg.backend !== "github" && cfg.backend !== "gitlab") return { backend: cfg.backend ?? null, login: null, name: null, profileUrl: null, avatarUrl: null, source: null };
  try {
    let r;
    if (cfg.backend === "github") {
      const api = githubApi();
      const { token } = findToken("github");
      r = await http(`${api}/user`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "User-Agent": "tensei" }, signal: AbortSignal.timeout(timeoutMs) }, "op.githubUser");
    } else {
      const host = checkHost(cfg.host);
      const api = gitlabApi(host);
      const { token } = findToken("gitlab", host);
      r = await http(`${api}/user`, { headers: { "PRIVATE-TOKEN": token }, signal: AbortSignal.timeout(timeoutMs) }, "op.gitlabUser");
    }
    if (r.ok) {
      const u = await r.json();
      // GitLab 프로젝트 액세스 토큰의 사용자는 봇이다. 사람 계정이 아니므로 저장소 주인으로 보여 준다.
      if (!u?.bot) return accountFrom(cfg, u);
    }
  } catch {
    /* 아래에서 저장소 주인으로 */
  }
  const owner = String(cfg.repo ?? "").split("/")[0];
  const guess =
    cfg.backend === "github"
      ? { login: owner, avatar_url: /^[\w-]{1,39}$/.test(owner) ? `https://avatars.githubusercontent.com/${owner}` : null }
      : { username: owner };
  return accountFrom(cfg, guess, "owner");
}
