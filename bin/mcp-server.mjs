#!/usr/bin/env node
// tensei MCP 서버 — stdio, 줄 단위 JSON-RPC. 외부 패키지 없이 필요한 메서드만 구현한다.

import fs from "node:fs";
import readline from "node:readline";
import * as core from "../lib/core.mjs";

const PROTOCOL = "2025-06-18";
// 버전은 plugin.json 하나에서만 관리한다 (CHANGELOG.md 참고).
const VERSION = JSON.parse(fs.readFileSync(new URL("../.claude-plugin/plugin.json", import.meta.url), "utf8")).version;

const TOOLS = [
  {
    name: "tensei_machines",
    description: "저장소에 세션을 올린 컴퓨터 목록과 이 컴퓨터의 이름을 보여 준다. 사용자가 말한 컴퓨터 이름이 정확한지 모를 때 먼저 부른다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tensei_list_sessions",
    description: "지정한 컴퓨터에서 백업된 Claude Code 대화 세션 목록을 최신순으로 보여 준다. 각 항목에 세션 ID, 제목(첫 요청), 작업 경로, 메시지 수, 마지막 갱신 시각, 지금 바통을 가진 컴퓨터가 있다.",
    inputSchema: {
      type: "object",
      properties: {
        machine: { type: "string", description: "컴퓨터 이름. tensei_machines 의 이름과 정확히 같아야 한다." },
        limit: { type: "number", description: "최대 개수 (기본 20)" },
      },
      required: ["machine"],
    },
  },
  {
    name: "tensei_restore_session",
    description: "다른 컴퓨터의 세션을 이 컴퓨터로 이어받는다. 대화 기록 원본 전체를 이 컴퓨터의 Claude Code 세션 폴더에 복원하고, 경로를 이 컴퓨터에 맞게 바꾸고, 바통을 이 컴퓨터로 가져온다. 결과의 command 를 사용자가 새 터미널에서 실행하면 원래 대화가 그대로 이어진다. 사용자가 어떤 세션을 이어받을지 분명히 고른 뒤에만 부른다.",
    inputSchema: {
      type: "object",
      properties: {
        machine: { type: "string", description: "세션이 있는 컴퓨터 이름" },
        sessionId: { type: "string", description: "이어받을 세션 ID" },
        targetCwd: { type: "string", description: "이 컴퓨터에서 쓸 작업 경로. 원래 경로와 다를 때만 준다." },
      },
      required: ["machine", "sessionId"],
    },
  },
  {
    name: "tensei_open_dashboard",
    description: "tensei 대시보드를 브라우저로 연다. 저장소 설정, 다른 PC 연결, 세션 둘러보기와 이어받기를 클릭으로 할 수 있다. 사용자가 대시보드·화면·GUI 를 원하거나, 처음 설정해야 할 때 부른다. 이 PC에서만 열린다.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "tensei_take_baton",
    description: "대화 기록은 옮기지 않고 바통만 이 컴퓨터로 가져온다. 이미 이 컴퓨터에 최신 기록이 있는데 바통만 다른 곳에 있을 때 쓴다.",
    inputSchema: {
      type: "object",
      properties: { sessionId: { type: "string" } },
      required: ["sessionId"],
    },
  },
];

let dashboard = null;

async function call(name, args) {
  const cfg = core.loadConfig();
  switch (name) {
    case "tensei_machines":
      return { thisMachine: cfg.machine, store: cfg.backend ? core.openStore(cfg).label : null, machines: await core.listMachines(cfg) };
    case "tensei_list_sessions":
      return core.listSessions(cfg, args.machine, { limit: args.limit ?? 20 });
    case "tensei_restore_session":
      return core.restore(cfg, args);
    case "tensei_take_baton":
      return core.takeBaton(cfg, args.sessionId);
    case "tensei_open_dashboard": {
      // MCP 서버가 살아 있는 동안(이 Claude Code 세션 동안) 대시보드도 켜 둔다.
      if (!dashboard) {
        const { startUi } = await import("../lib/ui-server.mjs");
        dashboard = await startUi({ open: true });
      } else {
        const { spawn } = await import("node:child_process");
        const [c, a] = process.platform === "win32" ? ["cmd", ["/c", "start", "", dashboard.url]] : process.platform === "darwin" ? ["open", [dashboard.url]] : ["xdg-open", [dashboard.url]];
        spawn(c, a, { detached: true, stdio: "ignore" }).unref();
      }
      return { opened: true, note: "브라우저에 대시보드를 열었습니다. 주소에는 접속 토큰이 들어 있으니 사용자에게 다시 보여 주지 마세요." };
    }
    default:
      throw new Error(`알 수 없는 도구: ${name}`);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "Parse error" } });
  }
  const { id, method, params } = req;
  if (id === undefined) return; // 알림(notifications/*)에는 답하지 않는다.
  try {
    if (method === "initialize") {
      return send({ id, result: { protocolVersion: params?.protocolVersion ?? PROTOCOL, capabilities: { tools: {} }, serverInfo: { name: "tensei", version: VERSION } } });
    }
    if (method === "ping") return send({ id, result: {} });
    if (method === "tools/list") return send({ id, result: { tools: TOOLS } });
    if (method === "tools/call") {
      try {
        const r = await call(params.name, params.arguments ?? {});
        return send({ id, result: { content: [{ type: "text", text: JSON.stringify(r, null, 2) }] } });
      } catch (e) {
        return send({ id, result: { isError: true, content: [{ type: "text", text: e.message }] } });
      }
    }
    send({ id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (e) {
    send({ id, error: { code: -32603, message: e.message } });
  }
});
