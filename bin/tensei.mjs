#!/usr/bin/env node
// tensei CLI — 사람이 직접 쓰는 명령과, 플러그인 훅이 부르는 명령을 함께 둔다.
//
//   tensei init --machine <이름> --backend github|gitlab|folder [--repo owner/name] [--host gitlab.example.com] [--store <폴더>] [--key <키>]
//   tensei link                       다른 PC에서 실행할 연결 명령 보여 주기 (키 포함)
//   tensei status
//   tensei machines
//   tensei list [machine]
//   tensei pull <machine> <sessionId> [--cwd <경로>]
//   tensei take <sessionId>
//   tensei ui [--port 4377] [--no-open]   이 PC에서만 열리는 대시보드
//   tensei hook stop|session-start    (훅 전용: stdin 으로 훅 입력 JSON 을 받는다)

import * as core from "../lib/core.mjs";

const [cmd, ...rest] = process.argv.slice(2);

function flag(name) {
  const i = rest.indexOf(`--${name}`);
  return i >= 0 ? rest[i + 1] : undefined;
}
const positional = () => rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--")));

function readStdin() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("");
    let s = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (d) => (s += d));
    process.stdin.on("end", () => resolve(s));
  });
}

function out(o) {
  process.stdout.write(JSON.stringify(o));
}

function print(o) {
  console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));
}

// 훅은 실패해도 Claude 작업을 막으면 안 된다. 오류는 알리고 항상 0 으로 끝낸다.
async function hook(kind) {
  let input = {};
  try {
    input = JSON.parse((await readStdin()) || "{}");
  } catch {
    /* 무시 */
  }
  const cfg = core.loadConfig();
  if (!cfg.backend) return; // 설정 전이면 조용히 넘어간다.
  const args = { sessionId: input.session_id, transcriptPath: input.transcript_path, cwd: input.cwd };
  try {
    if (kind === "stop") {
      const r = await core.backup(cfg, args);
      if (r.status === "held-elsewhere") {
        out({ systemMessage: `⚠ tensei: 이 세션은 '${r.baton.holder}' 로 넘어갔습니다 (${r.baton.at}). 여기서 계속하면 대화가 갈라지고, 이 PC의 내용은 올라가지 않습니다. 이 PC에서 계속하려면 \`tensei take ${args.sessionId}\` 로 바통을 가져오세요.` });
      }
    } else if (kind === "session-start") {
      if (!args.sessionId) return;
      const b = await core.getBaton(cfg, args.sessionId);
      if (b && b.holder !== cfg.machine) {
        out({ systemMessage: `⚠ tensei: 이 세션의 바통은 '${b.holder}' 에 있습니다. 최신 대화는 그쪽에 있을 수 있습니다. "${b.holder} 의 세션 목록 불러와줘" 로 이어받으세요.` });
      }
    }
  } catch (e) {
    out({ systemMessage: `tensei: 백업 실패 — ${e.message}` });
  }
}

async function init() {
  const backend = flag("backend") || (flag("store") ? "folder" : flag("repo") ? "github" : null);
  if (!backend) throw new Error("--backend github|gitlab|folder 중 하나를 고르세요.");
  const key = flag("key");
  // --key 가 있으면 다른 PC가 쓰는 저장소에 연결하는 것이다: 저장소를 새로 만들지 않는다.
  const r = await core.setup({ machine: flag("machine"), backend, repo: flag("repo"), host: flag("host"), store: flag("store"), key, join: !!key, encrypt: rest.includes("--encrypt") });
  const others = r.otherMachines.join(", ");
  const how = r.created ? "새로 만듦" : others ? `기존 저장소에 연결, ${others} 의 기록을 읽을 수 있음` : "기존 것 사용";
  print(`✓ 설정 완료: ${r.machine} → ${r.label} (${how})${r.encrypted ? ", 암호화 켜짐" : ""}`);
  if (others) print(`  다른 PC의 세션은 Claude Code 에서 "${r.otherMachines[0]} 의 세션 목록 불러와줘" 라고 하거나 \`tensei ui\` 로 볼 수 있습니다.`);
  if (r.createdKey) {
    print("\n  새 암호화 키를 만들어 이 PC에 보관했습니다. 다른 PC를 연결하려면:");
    print("  1. 그 PC에 tensei 플러그인을 설치합니다.");
    print("  2. 이 PC에서 `tensei link` 를 실행해 연결 명령을 봅니다 (키가 들어 있습니다).");
    print("  3. 그 명령을 그 PC의 터미널에 직접 입력하거나, 그 PC 대시보드(tensei ui)에서 '다른 PC에서 이미 쓰고 있어요'를 골라 붙여 넣습니다.");
  }
}

function link() {
  print("다른 PC에서 아래 명령을 실행하세요. 암호화 키가 들어 있으니 메신저·이슈 등에 붙여 넣지 마세요.\n");
  print(core.linkCommand());
}

async function main() {
  const cfg = core.loadConfig();
  const pos = positional();
  switch (cmd) {
    case "init":
      return init();
    case "link":
      return link();
    case "status": {
      const s = cfg.backend ? core.openStore(cfg) : null;
      return print({ machine: cfg.machine, backend: cfg.backend, store: s?.label ?? null, encrypted: !!cfg.key, config: core.CONFIG_PATH });
    }
    case "machines":
      return print(await core.listMachines(cfg));
    case "list":
      for (const s of await core.listSessions(cfg, pos[0] ?? cfg.machine)) {
        print(`${s.updatedAt.slice(0, 16).replace("T", " ")}  ${s.sessionId}  [${s.holder}]  ${s.title}  (${s.messages}개)  ${s.cwd}`);
      }
      return;
    case "pull":
      return print(await core.restore(cfg, { machine: pos[0], sessionId: pos[1], targetCwd: flag("cwd") }));
    case "take":
      return print(await core.takeBaton(cfg, pos[0]));
    case "ui": {
      const { startUi } = await import("../lib/ui-server.mjs");
      const ui = await startUi({ port: Number(flag("port")) || 4377, open: !rest.includes("--no-open") });
      print(`tensei 대시보드: ${ui.url}\n(이 창을 닫거나 Ctrl+C 를 누르면 꺼집니다)`);
      return new Promise(() => {}); // 계속 실행
    }
    case "hook":
      return hook(pos[0]);
    default:
      print("사용법: tensei ui|init|link|status|machines|list|pull|take|hook");
      process.exitCode = 1;
  }
}

main().catch((e) => {
  if (cmd === "hook") return; // 훅은 절대 실패로 끝내지 않는다.
  console.error(`tensei: ${e.message}`);
  process.exitCode = 1;
});
