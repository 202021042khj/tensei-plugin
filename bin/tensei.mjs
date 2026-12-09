#!/usr/bin/env node
// tensei CLI — 사람이 직접 쓰는 명령과, 플러그인 훅이 부르는 명령을 함께 둔다.
//
//   tensei init --machine <이름> --backend github|gitlab|folder [--repo owner/name] [--host gitlab.example.com] [--store <폴더>] [--no-encrypt]
//   tensei link                       다른 PC를 연결할 연결 코드(비밀 값)와 그 PC에서 실행할 명령 보여 주기
//   tensei join --machine <이름> [--store <폴더>]   연결 코드로 다른 PC가 쓰는 저장소에 연결
//                                     (코드는 숨김 입력, stdin, 또는 TENSEI_CONNECT 환경 변수로 받는다. 명령 인자로는 받지 않는다)
//   tensei rekey [--yes]              암호화 키 교체 (모든 PC의 기록을 새 키로 다시 암호화)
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

// 경고는 stderr 로 보낸다 (출력을 파이프로 받는 경우에도 섞이지 않게).
function warn(s) {
  console.error(s);
}

// Stop 훅이 업로드 뒤 보여 주는 한 줄 알림.
function uploadedMessage(r) {
  return `✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 (${r.label} · 메시지 ${r.meta.messages}개)`;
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
      // 이번 턴에 대화 조각을 실제로 올렸을 때만 한 줄로 알린다 (변경 없음·설정 전이면 조용히).
      // label 은 저장소 이름뿐이라 키·토큰이 들어가지 않는다.
      if (r.status === "uploaded" && r.written > 0) {
        out({ systemMessage: uploadedMessage(r) });
      } else if (r.status === "key-changed") {
        // 다른 PC가 키를 바꿨다. 예전 키로는 올리지 않고 다시 연결하라고 알린다.
        out({ systemMessage: `⚠ tensei: ${r.message}` });
      } else if (r.status === "held-elsewhere") {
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
    out({ systemMessage: e.code === "KEY_CHANGED" ? `⚠ tensei: ${e.message}` : `tensei: 백업 실패 — ${e.message}` });
  }
}

// 붙여 넣을 때 터미널이 끼워 보낼 수 있는 제어 문자(bracketed paste 등)는 뺀다.
const stripControl = (s) => s.replace(/\x1b\[[0-9;]*[~A-Za-z]/g, "").replace(/[\u0000-\u001f\u007f]/g, "");

// 연결 코드가 끝까지 들어왔는지. 코드는 JSON 을 감싼 것이라, 중간에 잘린 코드는 풀리지 않는다.
function codeComplete(s) {
  try {
    core.parseConnectCode(s);
    return true;
  } catch {
    return false;
  }
}

// 연결 코드처럼 화면·셸 기록에 남기면 안 되는 값을 입력받는다. 터미널이면 입력한 글자를 화면에 보이지 않는다.
// 터미널 폭보다 긴 코드는 복사할 때 줄이 나뉘어 들어올 수 있다. 코드가 다 들어올 때까지 다음 줄을 이어 받고,
// 빈 줄(Enter 한 번 더)이 오면 거기서 끝낸다.
function promptSecret(question) {
  return new Promise((resolve, reject) => {
    const input = process.stdin;
    process.stderr.write(question);
    input.setEncoding("utf8");
    let s = "";
    if (!input.isTTY) {
      // 파이프, Git Bash 의 mintty 등
      let settled = false;
      const finish = (v) => {
        if (settled) return;
        settled = true;
        input.off("data", onData);
        input.pause();
        process.stderr.write("\n");
        resolve(v);
      };
      const onData = (d) => {
        s += d;
        const lines = s.split(/\r?\n/);
        lines.pop(); // 아직 끝나지 않은 줄
        let acc = "";
        for (const l of lines) {
          if (!l.trim()) {
            if (acc) return finish(acc);
            continue;
          }
          acc += l;
          if (codeComplete(acc)) return finish(acc);
        }
      };
      input.on("data", onData);
      input.once("end", () => finish(s.split(/\r?\n/).join("")));
      return;
    }
    let prev = "", hinted = false, blank = true;
    const done = (err) => {
      input.off("data", onData);
      input.setRawMode(false);
      input.pause();
      process.stderr.write("\n");
      if (err) return reject(err);
      resolve(stripControl(s));
    };
    const onData = (chunk) => {
      for (const ch of chunk) {
        const p = prev;
        prev = ch;
        if (ch === "\n" && p === "\r") continue; // \r\n 은 줄바꿈 하나
        if (ch === "\r" || ch === "\n") {
          if (!stripControl(s).trim() || blank || codeComplete(stripControl(s))) return done();
          blank = true;
          if (!hinted) {
            hinted = true;
            process.stderr.write("\n(이어지는 줄을 받는 중… 다 붙여 넣었으면 Enter 를 한 번 더 누르세요) ");
          }
          continue;
        }
        if (ch === "\u0003") return done(new Error("취소했습니다."));
        blank = false;
        if (ch === "\u007f" || ch === "\b") s = s.slice(0, -1);
        else s += ch;
      }
    };
    input.setRawMode(true);
    input.resume();
    input.on("data", onData);
  });
}

async function confirm(question) {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return /^(y|yes|예|네)$/i.test((await rl.question(question)).trim());
  } finally {
    rl.close();
  }
}

const KEY_ARG_WARNING =
  "⚠ tensei: --key 값은 셸 기록(PowerShell 의 PSReadLine, ~/.zsh_history, ~/.bash_history 등)과 프로세스 목록에 남습니다.\n" +
  "  다음부터는 `tensei join --machine <이름>` 을 실행하고 연결 코드를 붙여 넣으세요. 이미 남은 기록은 직접 지우거나, 걱정되면 `tensei rekey` 로 키를 바꾸세요.";

function reportSetup(r) {
  const others = r.otherMachines.join(", ");
  const how = r.created ? "새로 만듦" : others ? `기존 저장소에 연결, ${others} 의 기록을 읽을 수 있음` : "기존 것 사용";
  print(`✓ 설정 완료: ${r.machine} → ${r.label} (${how})${r.encrypted ? ", 암호화 켜짐" : ", 암호화 꺼짐"}`);
  if (r.plainStore) print("  이 폴더는 암호화 없이 쓰이고 있어서 이 PC도 암호화 없이 씁니다. 켜려면 아무 PC에서나 `tensei rekey` 를 실행하세요.");
  if (others) print(`  다른 PC의 세션은 Claude Code 에서 "${r.otherMachines[0]} 의 세션 목록 불러와줘" 라고 하거나 \`tensei ui\` 로 볼 수 있습니다.`);
  if (r.createdKey) {
    print("\n  새 암호화 키를 만들어 이 PC에 보관했습니다. 다른 PC를 연결하려면:");
    print("  1. 그 PC에 tensei 플러그인과 tensei 명령을 설치합니다.");
    print("  2. 이 PC에서 `tensei link` 를 실행해 연결 코드를 봅니다 (키가 들어 있는 비밀 값입니다).");
    print("  3. 그 PC에서 `tensei join --machine <그-PC-이름>` 을 실행하고, 연결 코드를 물으면 붙여 넣습니다.");
    print("     또는 그 PC의 대시보드(tensei ui)에서 '다른 PC에서 이미 쓰고 있어요'를 골라 붙여 넣습니다.");
  }
}

async function init() {
  const backend = flag("backend") || (flag("store") ? "folder" : flag("repo") ? "github" : null);
  if (!backend) throw new Error("--backend github|gitlab|folder 중 하나를 고르세요.");
  const key = flag("key");
  // 예전 방식(0.1). 그대로 되지만 키가 셸 기록에 남는다고 알린다.
  if (key) warn(KEY_ARG_WARNING);
  // 암호화는 기본으로 켠다. 동기화 폴더만 --no-encrypt 로 끌 수 있다 (--encrypt 는 예전 호환용, 아무 일도 하지 않음).
  const noEncrypt = rest.includes("--no-encrypt");
  if (noEncrypt) warn("⚠ tensei: --no-encrypt — 대화 기록을 암호화하지 않고 폴더에 그대로 둡니다. 그 폴더를 동기화하는 서비스·기기에서 내용을 읽을 수 있습니다. 나중에 `tensei rekey` 로 암호화를 켤 수 있습니다.");
  // --key 가 있으면 다른 PC가 쓰는 저장소에 연결하는 것이다: 저장소를 새로 만들지 않는다.
  reportSetup(await core.setup({ machine: flag("machine"), backend, repo: flag("repo"), host: flag("host"), store: flag("store"), key, join: !!key, encrypt: !noEncrypt }));
}

// 연결 코드로 다른 PC가 쓰는 저장소에 연결한다. 코드는 명령 인자로 받지 않는다.
async function join() {
  if (positional().length || flag("key")) {
    throw new Error("연결 코드나 키는 명령 인자로 넣지 마세요 (셸 기록에 남습니다). `tensei join --machine <이 PC 이름>` 만 실행하고, 연결 코드를 물으면 붙여 넣으세요.");
  }
  const machine = flag("machine");
  if (!machine) throw new Error("--machine <이 PC 이름> 을 적으세요. 다른 PC와 겹치지 않는 영문·숫자 이름입니다.");
  const code = process.env.TENSEI_CONNECT || (await promptSecret("연결 코드를 붙여 넣고 Enter (처음 PC의 `tensei link` 에 나온 tensei-secret:v1:… 값. 줄이 나뉘어 복사됐어도 그대로 붙여 넣으면 됩니다. 화면에 표시되지 않음): "));
  if (!code.trim()) throw new Error("연결 코드가 비어 있습니다.");
  reportSetup(await core.setup({ machine, store: flag("store"), connect: code }));
}

function printLink({ code, command, encrypted }) {
  print(`  1. 그 PC에서 실행:  ${command}`);
  print("  2. 연결 코드를 물으면 아래 한 줄을 붙여 넣고 Enter (화면에 표시되지 않습니다).");
  print("     그 PC의 대시보드(tensei ui)에서 '다른 PC에서 이미 쓰고 있어요'를 골라 붙여 넣어도 됩니다.\n");
  print(encrypted ? "[비밀] 연결 코드 — 암호화 키가 들어 있습니다:" : "연결 코드:");
  print(code);
  print("\n⚠ 메신저·메일·이슈·문서에 붙여 넣지 마세요. 명령 줄 인자로도 넣지 마세요 (셸 기록에 남습니다).");
}

function link() {
  print("다른 PC를 이 저장소에 연결하는 방법:\n");
  printLink(core.linkInfo());
}

async function rekey(cfg) {
  print("암호화 키를 새로 만들고, 저장소에 있는 모든 PC의 기록을 새 키로 다시 암호화합니다.");
  print("  - 끝나면 다른 PC들은 예전 키로 올리지 않고 멈춥니다. 각 PC에서 새 연결 코드로 `tensei join` 을 다시 해야 합니다.");
  print("  - 도중에 실패하면 저장소의 키는 그대로이고, 지금 키를 계속 쓰면 됩니다.");
  print("  - 키를 바꾸는 동안에는 다른 PC에서 Claude Code 를 쓰지 마세요.");
  print("  - GitHub/GitLab 의 예전 커밋 이력에는 예전 키로 암호화된 기록이 남습니다. 키가 유출됐다면 저장소를 새로 만드는 것도 고려하세요.");
  if (!rest.includes("--yes")) {
    if (!process.stdin.isTTY) throw new Error("확인하려면 `tensei rekey --yes` 로 실행하세요.");
    if (!(await confirm("\n계속할까요? (y/N) "))) return print("취소했습니다.");
  }
  const r = await core.rekey(cfg, {
    onProgress: (p) => {
      if (p.phase === "copy") warn(`  다시 암호화하는 중… ${p.done}개`);
      else if (p.phase === "wait") warn(`  저장소의 요청 한도(rate limit)에 걸려 ${Math.ceil(p.ms / 1000)}초 기다렸다가 이어 갑니다… (창을 닫지 마세요)`);
      else if (p.phase === "cleanup") warn("  예전 위치의 파일을 지우는 중…");
    },
  });
  const names = (list) => list.slice(0, 5).join(", ") + (list.length > 5 ? ` 외 ${list.length - 5}개` : "");
  print(`\n✓ 키를 바꿨습니다. 파일 ${r.files}개를 새 키로 옮기고 예전 파일 ${r.removed}개를 정리했습니다 (${r.machines.join(", ") || "기록 없음"}).`);
  if (r.extra.length) print(`  세션 목록에 없거나 tensei 형식이 아닌 파일 ${r.extra.length}개(동기화 충돌 사본 등)는 옮기지 않고 지웠습니다: ${names(r.extra)}`);
  if (r.missing.length) warn(`⚠ 세션 목록에는 있는데 저장소에 없던 조각 ${r.missing.length}개가 있었습니다 (그 세션은 이어받기에 실패할 수 있습니다): ${names(r.missing)}`);
  if (r.leftover.length) {
    warn(`⚠ 예전 위치의 파일 ${r.leftover.length}개를 지우지 못했습니다: ${names(r.leftover)}`);
    warn(r.wasEncrypted ? "  예전 키로 암호화된 파일이라 새 키로는 쓰이지 않습니다. 직접 지워도 됩니다." : "  암호화되지 않은 대화 기록입니다. 직접 지우세요.");
  }
  print("  이 PC는 이미 새 키를 씁니다. 다른 PC마다 다시 연결하세요:\n");
  printLink(r);
}

// 토큰이 어디서 오는지 보여 준다. 토큰 값은 보이지 않는다.
async function tokenInfo(cfg) {
  if (!core.isRemote(cfg)) return undefined;
  const { tokenSource } = await import("../lib/stores.mjs");
  const t = tokenSource(cfg.backend);
  const dedicated = cfg.backend === "github" ? "TENSEI_GITHUB_TOKEN" : "TENSEI_GITLAB_TOKEN";
  if (!t?.source) return "없음";
  return t.dedicated ? t.source : `${t.source} (계정의 다른 저장소에도 접근할 수 있는 토큰일 수 있습니다. 세션 저장소 전용 토큰을 ${dedicated} 로 설정하는 것을 권합니다)`;
}

async function main() {
  const cfg = core.loadConfig();
  const pos = positional();
  switch (cmd) {
    case "init":
      return init();
    case "join":
      return join();
    case "link":
      return link();
    case "rekey":
      return rekey(cfg);
    case "status": {
      const s = cfg.backend ? core.openStore(cfg) : null;
      return print({ machine: cfg.machine, backend: cfg.backend, store: s?.label ?? null, encrypted: !!cfg.key, token: await tokenInfo(cfg), config: core.CONFIG_PATH });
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
      print("사용법: tensei ui|init|join|link|rekey|status|machines|list|pull|take|hook");
      process.exitCode = 1;
  }
}

main().catch((e) => {
  if (cmd === "hook") return; // 훅은 절대 실패로 끝내지 않는다.
  console.error(`tensei: ${e.message}`);
  process.exitCode = 1;
});
