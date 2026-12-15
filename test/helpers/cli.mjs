// bin/ 의 명령을 자식 프로세스로 부르고, 테스트용 PC 환경을 만드는 도우미.
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { root } from "./paths.mjs";
import { getForge } from "./forge.mjs";

// stdout 과 stderr 를 함께 돌려준다.
export function shAll(script, args, env, input = undefined) {
  return new Promise((resolve, reject) => {
    const p = execFile(process.execPath, [path.join(root, "bin", script), ...args], { env, encoding: "utf8", maxBuffer: 1 << 26 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${script} ${args.join(" ")} 실패: ${stderr || err.message}`));
      else resolve({ stdout, stderr });
    });
    p.stdin.end(input ?? "");
  });
}
/** @returns {Promise<string>} */
export const sh = async (script, args, env, input = undefined) => (await shAll(script, args, env, input)).stdout;

// MCP 도구 하나를 부른다. 반환: { isError, text, json, notes } (notes: 결과 뒤에 덧붙인 글들)
export async function mcpCall(env, name, args = {}) {
  const out = await sh("mcp-server.mjs", [], env, [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n");
  const r = out.trim().split("\n").map((l) => JSON.parse(l)).find((x) => x.id === 2).result;
  const text = r.content[0].text;
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 오류 문장 */
  }
  return { isError: !!r.isError, text, json, notes: r.content.slice(1).map((c) => c.text) };
}

// 테스트용 PC 환경. 실제 사용자의 키·토큰·저장소 설정이 섞이지 않게 tensei 관련 변수를 모두 지운다.
// 훅은 백그라운드 업로드가 끝나기를 (기본 1.5초 대신) 넉넉히 기다리게 해, 알림을 그 턴에 확인할 수 있게 한다.
// 커밋 사이 1분 간격은 따로 확인하는 테스트 밖에서는 끈다.
// 메시지 언어는 한국어로 고정한다 (TENSEI_LANG). 언어를 정하는 규칙은 language() 에서 따로 확인한다.
// 이 PC의 관리 설정(managed-settings.json)의 language 가 섞이지 않게 TENSEI_MANAGED_SETTINGS 를 비운다.
// 가짜 GitHub/GitLab 주소를 넣으므로 테스트 파일 맨 위에서 await useForge() 를 먼저 불러야 한다.
export function makeEnv(T, m, extra = {}) {
  const forge = getForge();
  const e = { ...process.env, TENSEI_HOME: path.join(T, m, ".tensei"), TENSEI_CLAUDE_HOME: path.join(T, m, ".claude"), TENSEI_GITHUB_API: `${forge.base}/gh`, TENSEI_GITLAB_API: `${forge.base}/gl/api/v4`, GITHUB_TOKEN: "gh-token", GITLAB_TOKEN: "gl-token", TENSEI_HOOK_WAIT_MS: "60000", TENSEI_MIN_COMMIT_GAP_MS: "0", TENSEI_LANG: "ko", TENSEI_MANAGED_SETTINGS: "" };
  for (const k of ["TENSEI_KEY", "TENSEI_MACHINE", "TENSEI_STORE", "TENSEI_BACKEND", "TENSEI_REPO", "TENSEI_CONNECT", "TENSEI_GITHUB_TOKEN", "TENSEI_GITLAB_TOKEN", "GH_TOKEN", "TENSEI_BATCH_BYTES", "TENSEI_CLOCK_OFFSET_MS"]) delete e[k];
  return { ...e, ...extra };
}

// 자동 백업은 간격(기본 1시간)마다 한 번이다. 턴마다 올라가는 것을 확인하는 시나리오는 훅을 부를 때마다 시계를 2시간씩 앞으로 돌린다.
// 시계는 프로세스(테스트 파일)마다 0 에서 시작해 앞으로만 간다.
let tick = 0;
export const later = (E) => ({ ...E, TENSEI_CLOCK_OFFSET_MS: String(++tick * 2 * 3600 * 1000) });

// 임시 폴더 지우기. 백그라운드 업로드 프로세스가 막 끝나는 중이면 Windows 에서 잠깐 실패할 수 있어 몇 번 다시 한다.
export const cleanup = (T) => fs.rmSync(T, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

// fn() 이 참이 될 때까지 50ms 마다 본다. ms 안에 안 되면 '<what> 기다리다 시간 초과'.
export async function waitFor(fn, what, ms = 30000) {
  for (const until = Date.now() + ms; !(await fn()); await new Promise((r) => setTimeout(r, 50))) if (Date.now() > until) throw new Error(`${what} 기다리다 시간 초과`);
}

// 백그라운드 업로드 프로세스가 모두 끝날 때까지 기다린다: 잠금 파일이 없고, 가져간(…taken-) 항목도,
// 바로 올려 달라는 요청(want)이 남은 항목도 없을 때. started: 훅이 막 띄운 업로드 프로세스가 대기열을 가져갈 때까지도 기다린다.
export async function workersIdle(E, ms = 30000, { started = false } = {}) {
  const lock = path.join(E.TENSEI_HOME, "locks", "worker.lock");
  const queue = path.join(E.TENSEI_HOME, "queue");
  const busy = () => {
    if (fs.existsSync(lock)) return true;
    let names = [];
    try {
      names = fs.readdirSync(queue);
    } catch {
      return false;
    }
    return names.some((f) => f.includes(".taken-") || (f.endsWith(".json") && (started || JSON.parse(fs.readFileSync(path.join(queue, f), "utf8")).want)));
  };
  const until = Date.now() + ms;
  while (busy()) {
    if (Date.now() > until) throw new Error("백그라운드 업로드가 끝나지 않음");
    await new Promise((r) => setTimeout(r, 100));
  }
}

// Stop 훅 출력에서 업로드 알림 한 줄을 꺼낸다.
export function uploadNotice(stdout) {
  const msg = JSON.parse(stdout).systemMessage;
  assert.ok(msg && !msg.includes("\n"), "알림은 한 줄이어야 함");
  return msg;
}

// 연결 코드 안의 값 (테스트에서 키를 비교하려고 푼다).
export function decodeCode(code) {
  assert.match(code ?? "", /^tensei-secret:v1:[A-Za-z0-9_-]+$/);
  return JSON.parse(Buffer.from(code.slice("tensei-secret:v1:".length), "base64url").toString("utf8"));
}
export const codeLine = (out) => out.split("\n").find((l) => l.startsWith("tensei-secret:v1:"));
