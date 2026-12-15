#!/usr/bin/env node
// tensei CLI — 사람이 직접 쓰는 명령과, 플러그인 훅이 부르는 명령을 함께 둔다.
//
//   tensei init --machine <이름> --backend github|gitlab|folder [--repo owner/name] [--host gitlab.example.com] [--store <폴더>] [--no-encrypt]  [--force]
//   tensei link                       다른 PC를 연결할 연결 코드(비밀 값)와 그 PC에서 실행할 명령 보여 주기
//   tensei join --machine <이름> [--store <폴더>] [--host <GitLab 호스트>]   연결 코드로 다른 PC가 쓰는 저장소에 연결
//                                     (코드는 숨김 입력, stdin, 또는 TENSEI_CONNECT 환경 변수로 받는다. 명령 인자로는 받지 않는다.
//                                      --host: 연결 코드가 gitlab.com 이 아닌 GitLab 서버를 가리킬 때, 터미널이 아니면 같은 서버를 적어 확인한다)
//   tensei rekey [--yes]              암호화 키 교체 (모든 PC의 기록을 새 키로 다시 암호화)
//   tensei status
//   tensei machines
//   tensei list [machine] [--all]    (--all: 다른 PC로 넘어가 그쪽에 사본이 있는 세션도 보여 주기)
//   tensei pull <machine> <sessionId> [--cwd <경로>]
//   tensei take <sessionId>
//   tensei upload [sessionId | --session <id>] [--title <제목>] [--transcript <파일>] [--cwd <경로>]
//                                     자동 백업 간격과 상관없이 지금 바로 올리고 끝날 때까지 기다리기
//                                     (세션 ID 없이 실행하면 아직 안 올라간 변경을 모두 올린다. --title 은 세션 하나를 올릴 때만)
//                                     Claude Code 안에서는 /tensei:upload [제목] 이 지금 대화를 올린다 (MCP 도구 tensei_upload_session)
//   tensei upload --worker            (훅이 띄우는 백그라운드 업로드 프로세스)
//   tensei upload --worker --when-due (세션을 끝낼 때 훅이 띄우는 예약 프로세스: 자동 백업 간격이 차면 올린다)
//   tensei config [--interval <분>] [--lang ko|en|auto]
//                                     자동 백업 간격(0 = 끄기, 15~1440, 기본 60)과 메시지 언어 보기·바꾸기
//                                     (auto: Claude Code 의 language 설정 → 대화 내용 → OS 언어 → 영어. lib/i18n.mjs)
//   tensei delete session <세션 ID | ID 앞부분 | 제목 앞부분> [--machine <이름>] [--yes]
//                                     저장소에서 세션 하나의 백업을 지우기 (맞는 세션이 여럿이면 지우지 않고 후보를 보여 준다)
//   tensei delete machine <이름> [--yes]   저장소에서 PC 하나의 기록과 그 PC가 가진 바통을 모두 지우기
//                                     (둘 다 대화 기록 파일은 지우지 않는다. 확인을 묻고, --yes 면 묻지 않는다)
//   tensei ui [--port 4377] [--no-open]   이 PC에서만 열리는 대시보드
//   tensei hook stop|session-start|session-end    (훅 전용: stdin 으로 훅 입력 JSON 을 받는다)

import path from "node:path";

import * as core from "../lib/core.mjs";
import { describe, t, useLang } from "../lib/i18n.mjs";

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

// 훅은 실패해도 Claude 작업을 막으면 안 된다. 오류는 알리고 항상 0 으로 끝낸다.
// 알림은 사용자가 Claude Code 에서 쓰는 언어로 (tensei 설정 → Claude Code 의 language → 이 세션의 최근 요청 → 영어).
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
    useLang({ setting: cfg.lang, cwd: input.cwd, claudeHome: cfg.claudeHome, transcriptPath: input.transcript_path, session: true });
  } catch {
    /* 언어를 못 정하면 영어 */
  }
  try {
    if (kind === "stop") {
      // 바뀐 세션을 적어 두기만 하고, 자동 백업 간격이 찼을 때만 백그라운드 업로드 프로세스를 띄운다 (lib/uploader.mjs).
      // 다 올라간 것만 "올렸습니다"로, 아직이면 "올리는 중"으로 알린다. 그 밖에는 조용히 (세션마다 처음 한 번만 다음 백업 시각).
      // 알림에는 저장소 이름과 메시지 수만 들어간다 (키·토큰은 들어가지 않는다).
      const { hookStop } = await import("../lib/uploader.mjs");
      const msg = await hookStop(cfg, args);
      if (msg) out({ systemMessage: msg });
    } else if (kind === "session-end") {
      // 세션을 끝낼 때 남은 변경을 자동 백업 간격이 찼으면 바로, 아니면 간격이 차는 시각에 올린다 (간격당 커밋 하나는 그대로).
      // Claude Code 는 이 훅을 hooks.json 의 timeout(10초)까지만 기다리고 출력도 보여 주지 않으므로 업로드·예약 프로세스만 띄운다.
      const { hookSessionEnd } = await import("../lib/uploader.mjs");
      await hookSessionEnd(cfg, args);
    } else if (kind === "session-start") {
      // 꺼지기 전에 다 못 올린 업로드가 있거나 자동 백업 간격이 찼으면 올린다.
      // 그 전에, 다른 PC가 대시보드에서 이 PC의 자동 백업 간격을 바꿔 두었으면 받아 쓴다. 실패해도·오래 걸려도(3초) 그냥 넘어간다.
      const { resumePending, syncSettings } = await import("../lib/uploader.mjs");
      await syncSettings(cfg, { timeoutMs: 3000 });
      await resumePending(core.loadConfig());
      if (!args.sessionId) return;
      const b = await core.getBaton(cfg, args.sessionId);
      if (b && b.holder !== cfg.machine) {
        out({ systemMessage: t("hook.batonElsewhere", { holder: b.holder }) });
      }
    }
  } catch (e) {
    out({ systemMessage: e.code === "KEY_CHANGED" ? t("hook.warn", { message: describe(e) }) : t("hook.failed", { message: describe(e) }) });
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
// single: Enter 한 번으로 끝낸다 (토큰처럼 한 줄로 붙여 넣는 값).
function promptSecret(question, { single = false } = {}) {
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
          if (single || !stripControl(s).trim() || blank || codeComplete(stripControl(s))) return done();
          blank = true;
          if (!hinted) {
            hinted = true;
            process.stderr.write(t("cli.pasteMore"));
          }
          continue;
        }
        if (ch === "\u0003") return done(new Error(t("cli.cancelled")));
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

function reportSetup(r) {
  const others = r.otherMachines.join(", ");
  const how = r.created ? t("cli.setup.created") : others ? t("cli.setup.joined", { others }) : t("cli.setup.existing");
  print(t("cli.setup.done", { machine: r.machine, label: r.label, how, enc: t(r.encrypted ? "cli.setup.encOn" : "cli.setup.encOff") }));
  if (r.plainStore) print(t("cli.setup.plainStore"));
  if (r.rejoined) print(t("cli.setup.rejoined", { machine: r.machine }));
  if (others) print(t("cli.setup.others", { first: r.otherMachines[0] }));
  if (r.createdKey) print(t("cli.setup.newKey"));
}

async function init() {
  const backend = flag("backend") || (flag("store") ? "folder" : flag("repo") ? "github" : null);
  if (!backend) throw new Error(t("cli.init.backendRequired"));
  const key = flag("key");
  // 예전 방식(0.1). 그대로 되지만 키가 셸 기록에 남는다고 알린다.
  if (key) warn(t("cli.keyArgWarning"));
  // 암호화는 기본으로 켠다. 동기화 폴더만 --no-encrypt 로 끌 수 있다 (--encrypt 는 예전 호환용, 아무 일도 하지 않음).
  const noEncrypt = rest.includes("--no-encrypt");
  if (noEncrypt) warn(t("cli.init.noEncrypt"));
  // --key 가 있으면 다른 PC가 쓰는 저장소에 연결하는 것이다: 저장소를 새로 만들지 않는다.
  const opts = { machine: flag("machine"), backend, repo: flag("repo"), host: flag("host"), store: flag("store"), key, join: !!key, encrypt: !noEncrypt, allowNonEmpty: rest.includes("--force") };
  const run = async () => {
    try {
      return await core.setup(opts);
    } catch (e) {
      // tensei 와 상관없는 파일이 있는 폴더: 터미널이면 물어보고, 아니면 --force 를 적으라는 오류 그대로.
      if (e.code !== "FOLDER_NOT_EMPTY" || !process.stdin.isTTY) throw e;
      warn(`tensei: ${describe(e)}`);
      if (!(await confirm(t("cli.init.notEmptyConfirm", { path: e.params.path })))) throw new Error(t("cli.cancelled"));
      return core.setup({ ...opts, allowNonEmpty: true });
    }
  };
  reportSetup(await withTokenPrompt(run, { backend, host: flag("host") }));
}

// 토큰이 없어서 설정이 멈추면 (터미널에서 직접 실행한 init·join 만) 그 자리에서 토큰을 숨김 입력으로 받아,
// 대시보드의 '토큰 바꾸기'와 같은 확인(changeToken)을 거쳐 ~/.tensei/tokens.json 에 저장하고 같은 명령을 이어 간다.
// 빈 입력이면 원래 오류(설치·로그인 안내)로 끝낸다. 훅·MCP·CI 처럼 터미널이 아니면 묻지 않고 오류 그대로.
// cfg: 확인할 저장소 { backend, host, repo? }. repo 가 있으면 그 저장소에 쓸 수 있는지도 본다 (join).
async function withTokenPrompt(run, cfg) {
  const { TOKEN_MISSING_CODES, changeToken } = await import("../lib/stores.mjs");
  for (let tries = 0; ; tries++) {
    try {
      return await run();
    } catch (e) {
      if (!TOKEN_MISSING_CODES.has(e?.code) || !process.stdin.isTTY || !process.stderr.isTTY || tries >= 3) throw e;
      const backend = e.params?.backend ?? cfg.backend;
      const host = backend === "gitlab" ? (e.params?.host ?? cfg.host) : undefined;
      warn(`tensei: ${describe(e)}`);
      warn(t(backend === "gitlab" ? "cli.token.gitlab" : "cli.token.github", { host: host || "gitlab.com" }));
      for (;;) {
        const token = (await promptSecret(t("cli.token.prompt"), { single: true })).trim();
        if (!token) throw e;
        try {
          await changeToken({ ...cfg, backend }, { backend, token, host });
          warn(t("cli.token.savedSetup"));
          break;
        } catch (err) {
          // 토큰 값은 오류 문구에 들어가지 않는다 (changeToken 이 넣지 않는다)
          warn(t("cli.token.retry", { error: describe(err) }));
        }
      }
    }
  }
}

// 연결 코드로 다른 PC가 쓰는 저장소에 연결한다. 코드는 명령 인자로 받지 않는다.
async function join() {
  if (positional().length || flag("key")) throw new Error(t("cli.join.noArgs"));
  const machine = flag("machine");
  if (!machine) throw new Error(t("cli.join.machineRequired"));
  const code = process.env.TENSEI_CONNECT || (await promptSecret(t("cli.join.prompt")));
  if (!code.trim()) throw new Error(t("cli.join.empty"));
  const link = core.parseConnectCode(code);
  await confirmGitlabHost(link);
  reportSetup(await withTokenPrompt(() => core.setup({ machine, store: flag("store"), connect: code }), { backend: link.backend, host: link.host, repo: link.repo }));
}

// 연결 코드가 gitlab.com 이 아닌 GitLab 서버를 가리키면, 그 서버로 토큰(TENSEI_GITLAB_TOKEN)을 보내기 전에 확인한다.
// 다른 사람이 준 연결 코드로 낯선 서버에 토큰을 보내지 않게 하려는 것이다. 터미널이 아니면 --host 로 같은 서버를 적어야 한다.
async function confirmGitlabHost(link) {
  const { isDefaultGitlabHost, normalizeHost } = await import("../lib/stores.mjs");
  if (link.backend !== "gitlab" || isDefaultGitlabHost(link.host)) return;
  // https://, 끝의 / 를 떼고 비교한다. 주소 모양이 아니면 GITLAB_HOST_INVALID 로 바로 알린다 (같은 안내를 되풀이하지 않게).
  if (flag("host") && normalizeHost(flag("host")) === link.host) return;
  const q = t("cli.gitlabHost.confirm", { host: link.host });
  if (!process.stdin.isTTY) throw new Error(t("cli.gitlabHost.needFlag", { host: link.host }));
  if (!(await confirm(q))) throw new Error(t("cli.gitlabHost.declined"));
}

function printLink({ code, command, encrypted }) {
  print(t("cli.link.steps", { command }));
  print(t(encrypted ? "cli.link.secret" : "cli.link.plain"));
  print(code);
  print(t("cli.link.warning"));
}

function link() {
  print(t("cli.link.intro"));
  printLink(core.linkInfo());
}

async function rekey(cfg) {
  print(t("cli.rekey.intro"));
  if (!rest.includes("--yes")) {
    if (!process.stdin.isTTY) throw new Error(t("cli.rekey.needYes"));
    if (!(await confirm(t("cli.rekey.confirm")))) return print(t("cli.cancelled"));
  }
  const r = await core.rekey(cfg, {
    onProgress: (p) => {
      if (p.phase === "wait-upload") warn(t("cli.rekey.waitUpload"));
      else if (p.phase === "copy") warn(t("cli.rekey.copy", { n: p.done }));
      else if (p.phase === "wait") warn(t("cli.rekey.rateWait", { seconds: Math.ceil(p.ms / 1000) }));
      else if (p.phase === "cleanup") warn(t("cli.rekey.cleanup"));
    },
  });
  const names = (list) => list.slice(0, 5).join(", ") + (list.length > 5 ? t("cli.names.more", { n: list.length - 5 }) : "");
  print(t("cli.rekey.done", { files: r.files, removed: r.removed, machines: r.machines.join(", ") || t("cli.rekey.noRecords") }));
  if (r.extra.length) print(t("cli.rekey.extra", { n: r.extra.length, names: names(r.extra) }));
  if (r.missing.length) warn(t("cli.rekey.missing", { n: r.missing.length, names: names(r.missing) }));
  if (r.leftover.length) {
    warn(t("cli.rekey.leftover", { n: r.leftover.length, names: names(r.leftover) }));
    warn(t(r.wasEncrypted ? "cli.rekey.leftoverEnc" : "cli.rekey.leftoverPlain"));
  }
  print(t("cli.rekey.reconnect"));
  printLink(r);
}

// ---------- 지우기 ----------
// 저장소의 백업만 지운다. 대화 기록 파일은 어느 PC에서도 건드리지 않는다. 확인을 받고(--yes 면 묻지 않음) 지운다.

const deleteNotes = () => [t("cli.delete.note1"), t("cli.delete.note2")];

// expected 가 있으면 그 글자를 그대로 입력해야 지운다 (PC 지우기). 없으면 y/N.
async function confirmDelete(again, expected) {
  if (rest.includes("--yes")) return true;
  if (!process.stdin.isTTY) throw new Error(t("cli.delete.needYes", { command: again }));
  if (!expected) return confirm(t("cli.delete.confirm"));
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  try {
    return (await rl.question(t("cli.delete.typeName", { name: expected }))).trim() === expected;
  } finally {
    rl.close();
  }
}

async function del(cfg) {
  if (!cfg.backend) throw new Error(t("err.notConfiguredInit"));
  const [what, target] = rest.filter((a, i) => !a.startsWith("--") && rest[i - 1] !== "--machine");
  if (what === "session") return deleteSessionCmd(cfg, target);
  if (what === "machine") return deleteMachineCmd(cfg, target);
  throw new Error(t("cli.delete.usage"));
}

// 저장소의 시각(UTC ISO)을 이 PC의 시각 "YYYY-MM-DD HH:MM" 으로 (훅 알림·대시보드와 같은 시각으로 보이게)
function localTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso ?? "");
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const sessionLine = (s) =>
  `${s.machine}  ${s.sessionId}  ${core.shownTitle(s)}${s.messages != null ? t("cli.delete.messages", { n: s.messages }) : ""}${s.updatedAt ? `  ${localTime(s.updatedAt)}` : ""}`;

async function deleteSessionCmd(cfg, q) {
  if (!q) throw new Error(t("cli.delete.sessionRequired"));
  const machine = flag("machine");
  if (rest.includes("--machine") && (!machine || machine.startsWith("--"))) throw new Error(t("cli.delete.machineFlag"));
  const found = await core.findSessions(cfg, q, { machine });
  if (!found.length) throw new Error(t("cli.delete.noMatch", { q, machine }));
  if (found.length > 1) {
    const shown = found.slice(0, 10).map((s) => `  ${sessionLine(s)}`).join("\n");
    throw new Error(t("cli.delete.ambiguous", { q, n: found.length, shown, more: found.length > 10 ? found.length - 10 : 0 }));
  }
  const s = found[0];
  print(t("cli.delete.sessionHeader"));
  print(`  ${sessionLine(s)}`);
  print(t("cli.delete.sessionWhat"));
  print(s.machine === cfg.machine ? t("cli.delete.sessionSelf") : t("cli.delete.sessionOther", { machine: s.machine }));
  for (const n of deleteNotes()) print(`  - ${n}`);
  if (!(await confirmDelete(`tensei delete session ${s.sessionId} --machine ${s.machine}`))) return print(t("cli.cancelled"));
  const r = await core.deleteSession(cfg, { machine: s.machine, sessionId: s.sessionId });
  print(t("cli.delete.sessionDone", { machine: r.machine, sessionId: r.sessionId, files: r.files, baton: r.batonRemoved }));
}

async function deleteMachineCmd(cfg, name) {
  if (!name) throw new Error(t("cli.delete.machineRequired"));
  const list = await core.listMachines(cfg);
  const m = list.find((x) => x.machine === name);
  if (!m) throw new Error(t("cli.delete.machineNotFound", { name, machines: list.map((x) => x.machine) }));
  print(t("cli.delete.machineHeader", { name, sessions: m.sessions ?? "?" }));
  if (name === cfg.machine) warn(t("cli.delete.machineSelf", { name }));
  else print(t("cli.delete.machineOther", { name }));
  for (const n of deleteNotes()) print(`  - ${n}`);
  if (!(await confirmDelete(`tensei delete machine ${name}`, name))) return print(t("cli.cancelled"));
  const r = await core.deleteMachine(cfg, { machine: name });
  print(t("cli.delete.machineDone", { machine: r.machine, files: r.files, batons: r.batons }));
  if (r.thisMachine) print(t("cli.delete.machineSelfAfter", { machine: r.machine }));
}

// 지금 바로 올리기 (자동 백업 간격과 상관없이). 훅이 띄우는 백그라운드 업로드와 같은 대기열·잠금을 쓴다
// (백그라운드 업로드가 돌고 있으면 그게 끝나기를 기다렸다가 남은 것을 올린다). 대시보드·/tensei:upload 와 같은 함수(uploadNow)를 쓴다.
async function upload(cfg) {
  const up = await import("../lib/uploader.mjs");
  if (rest.includes("--worker")) {
    // 백그라운드: 다른 업로드 프로세스가 돌고 있으면 끝나기를 기다렸다가 남은 것을 올린다.
    const { log } = await import("../lib/local.mjs");
    try {
      if (rest.includes("--when-due")) await up.runDeferred();
      else await up.runWorker({ wait: 10 * 60 * 1000 });
    } catch (e) {
      log(t("log.workerError", { error: e.message }));
    }
    return;
  }
  const sessionId = flag("session") ?? positional()[0];
  if (rest.includes("--session") && (!sessionId || sessionId.startsWith("--"))) throw new Error(t("cli.upload.sessionFlag"));
  const title = flag("title");
  if (rest.includes("--title") && (title === undefined || title.startsWith("--") || !core.cleanTitle(title))) throw new Error(t("cli.upload.titleFlag"));
  if (up.workerAlive()) warn(t("cli.upload.waitWorker"));
  let last = "";
  const r = await up.uploadNow(cfg, {
    sessionId,
    title,
    transcriptPath: flag("transcript"),
    cwd: flag("cwd"),
    onWait: ({ ms, reason }) => {
      const seconds = Math.ceil(ms / 1000);
      warn(t(reason === "gap" ? "cli.upload.waitGap" : "cli.upload.waitRate", { seconds }));
    },
    onProgress: ({ sessionId: id, done, total }) => {
      const s = t("cli.upload.progress", { id, done, total });
      if (s !== last && total) warn((last = s));
    },
    onResult: ({ sessionId: id, result: r }) => printUploadResult(id, r, sessionId, title),
  });
  if (r.nothing) print(r.noClaude ? t("cli.upload.noClaude", { dir: path.join(cfg.claudeHome, "projects") }) : t("cli.upload.nothing"));
}

// 세션 하나의 올리기 결과를 알린다. sessionId·title: 명령에 준 세션과 제목 (그 세션이면 붙인 제목도 알린다)
function printUploadResult(id, r, sessionId, title) {
  if (r.status === "uploaded") {
    // written 0 이어도 committed 면 제목 등 세션 정보만 바꿔 커밋한 것이다.
    if (r.revived) print(t("cli.upload.revived", { id }));
    print(
      r.written
        ? t("cli.upload.uploaded", { id, label: r.label, messages: r.meta.messages, written: r.written })
        : r.committed
          ? t("cli.upload.titleOnly", { id })
          : t("cli.upload.already", { id }),
    );
    if (id === sessionId && core.cleanTitle(title)) print(t("cli.upload.title", { title: r.meta.title }));
  }
  else if (r.status === "unchanged") print(t("cli.upload.already", { id }));
  else if (r.status === "held-elsewhere") print(t("cli.upload.held", { id, holder: r.baton.holder }));
  else if (r.status === "key-changed" || r.status === "machine-deleted") print(t("cli.upload.warn", { message: describe(r) }));
  else if (r.status === "deleted") print(t("cli.upload.warnId", { id, message: core.sessionDeletedHelp() }));
  else if (r.status === "no-transcript") print(t("cli.upload.noTranscript", { id }));
  else {
    print(t("cli.upload.failed", { id, message: r.message || r.msg ? describe(r) : t("upload.failedDefault") }));
    process.exitCode = 1;
  }
}

// 자동 백업 간격과 메시지 언어 보기·바꾸기. 언어는 저장소를 설정하기 전에도 바꿀 수 있다.
async function config(cfg) {
  const v = flag("interval");
  if (rest.includes("--interval") && (v === undefined || v.startsWith("--"))) throw new Error(t("cli.config.intervalFlag"));
  const lang = flag("lang");
  if (rest.includes("--lang") && (lang === undefined || lang.startsWith("--"))) throw new Error(t("cli.config.langFlag"));
  if (lang !== undefined) {
    core.saveLang(lang);
    // 바꾼 언어로 이어서 알린다
    cfg = core.loadConfig();
    useCliLang(cfg);
    print(langLine(cfg, true));
    if (v === undefined) return;
  }
  if (!cfg.backend) {
    if (v !== undefined) throw new Error(t("err.notConfiguredInit"));
    return print(langLine(cfg, false));
  }
  const up = await import("../lib/uploader.mjs");
  // 바꾸면 저장소의 이 PC 설정에도 적는다. 보기만 할 때는 다른 PC가 대시보드에서 바꿔 둔 이 PC의 간격을 먼저 받아 쓴다.
  // 저장소에 닿지 못해도 이 PC의 설정으로 그대로 한다.
  let info;
  if (v !== undefined) info = await up.setIntervalMinutes(v);
  else {
    await up.syncSettings(cfg, { timeoutMs: 5000 });
    info = up.scheduleInfo(core.loadConfig());
  }
  print(scheduleLine(up, info, v !== undefined));
  if (v === undefined && lang === undefined) print(langLine(cfg, false));
}

function langLine(cfg, changed) {
  const info = core.langInfo({}, cfg);
  return t("cli.config.lang", { ...info, changed });
}

function scheduleLine(up, info, changed) {
  const mark = changed ? "✓ " : "";
  if (!info.interval) return t("cli.sched.off", { mark });
  const time = up.clockLabel(info.nextAutoAt);
  const next = info.pending.length ? t("cli.sched.next", { time }) : t("cli.sched.noPending");
  const end = info.scheduled ? t("cli.sched.endScheduled", { time }) : t("cli.sched.endSame");
  return t("cli.sched.line", { mark, interval: info.intervalLabel, next, end });
}

// 토큰이 어디서 오는지 보여 준다. 토큰 값은 보이지 않는다.
async function tokenInfo(cfg) {
  if (!core.isRemote(cfg)) return undefined;
  const { tokenSource } = await import("../lib/stores.mjs");
  const src = tokenSource(cfg.backend, cfg.host);
  const dedicated = cfg.backend === "github" ? "TENSEI_GITHUB_TOKEN" : "TENSEI_GITLAB_TOKEN";
  if (!src?.source) return t("cli.token.none");
  // 대시보드에서 저장한 토큰 (~/.tensei/tokens.json). 끝 4글자만 보인다.
  if (src.saved) return t("cli.token.saved", { last4: src.last4 ?? "" });
  return src.dedicated ? src.source : t("cli.token.broad", { source: src.source, dedicated });
}

// CLI 의 언어: tensei 설정 → Claude Code 의 language (지금 폴더 기준) → OS·터미널 언어 → 영어
function useCliLang(cfg) {
  try {
    useLang({ setting: cfg.lang, cwd: process.cwd(), claudeHome: cfg.claudeHome });
  } catch {
    /* 영어 */
  }
}

async function main() {
  let cfg = core.loadConfig();
  // 훅은 훅 입력(대화 기록)으로 따로 정한다
  if (cmd !== "hook") useCliLang(cfg);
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
    case "status":
      return statusCmd(cfg);
    case "machines":
      return print(await core.listMachines(cfg));
    case "list": {
      // 다른 PC로 넘어가 그쪽에 사본이 있는 세션(movedTo)은 숨기고 한 줄로 알린다. --all 이면 함께 보여 준다.
      // --all 은 값을 받지 않는 표시라서, 그 뒤의 PC 이름(tensei list --all pcA)도 위치 인자로 본다.
      const machine = rest.find((a) => !a.startsWith("--")) ?? cfg.machine;
      const all = rest.includes("--all");
      // 숨길 세션을 빼고도 20개를 보여 주도록 넉넉히 받는다.
      const list = await core.listSessions(cfg, machine, { limit: 50 });
      const { shown, moved, holders } = core.splitMoved(list);
      for (const s of (all ? list : shown).slice(0, 20)) {
        const tag = s.movedTo ? `  ${t("cli.list.movedTo", { holder: s.movedTo })}` : s.from ? `  ${t("cli.list.from", { from: s.from })}` : "";
        print(`${localTime(s.updatedAt)}  ${s.sessionId}  [${s.holder}]  ${core.shownTitle(s)}  ${t("cli.list.messages", { n: s.messages })}  ${s.cwd}${tag}`);
      }
      if (moved.length && !all) print(t("cli.list.movedHidden", { n: moved.length, holders: holders.join(", "), machine }));
      return;
    }
    case "pull": {
      const r = await core.restore(cfg, { machine: pos[0], sessionId: pos[1], targetCwd: flag("cwd") });
      // 원래 PC의 마지막 몇 턴은 아직 올라오지 않았을 수 있다. 얼마나 된 백업인지 알린다.
      if (r.note) warn(`ⓘ ${r.note}`);
      if (r.cwdNote) warn(`ⓘ ${r.cwdNote} (${r.cwd})`);
      return print(r);
    }
    case "take":
      return print(await core.takeBaton(cfg, pos[0]));
    case "upload":
      return upload(cfg);
    case "config":
      return config(cfg);
    case "delete":
      return del(cfg);
    // 자동 백업에서 빼기 / 다시 넣기: tensei exclude <세션 ID>, tensei include <세션 ID>. 인자 없는 exclude 는 큰 세션·뺀 세션 목록.
    case "exclude":
    case "include":
      return excludeCmd(cfg, pos);
    // 저장소 크기
    case "size": {
      const r = await core.storeSize(cfg);
      return print(t(r.bytes == null ? "cli.size.unknown" : r.warn ? "cli.size.warn" : r.limit ? "cli.size.line" : "cli.size.noLimit", { label: r.label, mb: r.bytes == null ? "" : (r.bytes / 1048576).toFixed(1), limitMb: r.limit ? Math.round(r.limit / 1048576) : "" }));
    }
    // 이력 정리 (GitHub): tensei compact --yes
    case "compact": {
      if (!rest.includes("--yes")) return print(t("cli.compact.confirm"));
      const r = await core.compactStore(cfg);
      return print(r.compacted ? t("cli.compact.done", { before: r.before, after: r.after }) : t("cli.compact.nothing"));
    }
    case "ui":
      return uiCmd();
    case "hook":
      return hook(pos[0]);
    default:
      print(t("cli.usage"));
      process.exitCode = 1;
  }
}

// tensei status: 이 PC의 설정·저장소·토큰·언어·자동 백업 상태
async function statusCmd(cfg) {
  const s = cfg.backend ? core.openStore(cfg) : null;
  const up = cfg.backend ? await import("../lib/uploader.mjs") : null;
  // 다른 PC가 대시보드에서 이 PC의 자동 백업 간격을 바꿔 두었으면 먼저 받아 쓴다 (실패해도 이 PC의 설정으로 보여 준다)
  if (up) {
    await up.syncSettings(cfg, { timeoutMs: 5000 });
    cfg = core.loadConfig();
  }
  const sched = up?.scheduleInfo(cfg);
  return print({
    machine: cfg.machine,
    backend: cfg.backend,
    store: s?.label ?? null,
    encrypted: !!cfg.key,
    token: await tokenInfo(cfg),
    config: core.configPath(),
    // 메시지 언어: { setting: ko | en | auto, lang, source }
    lang: core.langInfo({}, cfg),
    ...(sched
      ? {
          autoBackup: scheduleLine(up, sched, false),
          interval: sched.interval,
          nextAutoBackupAt: sched.interval ? sched.nextAutoAt : null,
          pendingSessions: sched.pending.length,
          ...(sched.backoffUntil ? { rateLimitedUntil: sched.backoffUntil } : {}),
          // 이 PC가 저장소에서 지워졌다 (다시 연결하기 전에는 아무것도 올리지 않는다)
          ...(sched.machineDeleted ? { machineDeleted: true, warning: core.machineDeletedHelp(cfg.machine) } : {}),
        }
      : {}),
  });
}

// tensei exclude|include <세션 ID>. 인자 없는 exclude 는 큰 세션·뺀 세션 목록.
async function excludeCmd(cfg, pos) {
  const up = await import("../lib/uploader.mjs");
  if (!pos[0]) {
    if (cmd === "include") throw new Error(t("cli.exclude.needId"));
    const { threshold, sessions } = up.largeSessions(cfg);
    print(t("cli.exclude.listHead", { mb: Math.round(threshold / 1048576) }));
    for (const s of sessions) print(t("cli.exclude.row", { sessionId: s.sessionId, mb: (s.bytes / 1048576).toFixed(1), state: t(s.excluded ? "cli.exclude.stateOff" : "cli.exclude.stateOn"), first: s.uploaded ? "" : t("cli.exclude.first"), cwd: s.cwd ?? "" }));
    if (!sessions.length) print(t("cli.exclude.none"));
    return;
  }
  const r = up.setExcluded(cfg, pos[0], cmd === "exclude");
  return print(t(r.excluded ? "cli.exclude.done" : "cli.exclude.undone", { sessionId: r.sessionId }));
}

// tensei ui: 대시보드를 띄우고 계속 실행한다.
async function uiCmd() {
  const { startUi } = await import("../lib/ui-server.mjs");
  // 대시보드의 '끄기' 버튼으로 서버가 닫히면 이 명령도 끝낸다.
  const ui = await startUi({
    port: Number(flag("port")) || 4377,
    open: !rest.includes("--no-open"),
    onStop: () => {
      print(t("cli.ui.stopped"));
      process.exit(0);
    },
  });
  print(t("cli.ui.running", { url: ui.url }));
  return new Promise(() => {}); // 계속 실행
}

main().catch((e) => {
  if (cmd === "hook") return; // 훅은 절대 실패로 끝내지 않는다.
  console.error(`tensei: ${describe(e)}`);
  process.exitCode = 1;
});
