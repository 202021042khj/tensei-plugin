// 저장소·대화 기록을 직접 만들고 들여다보는 도우미.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import assert from "node:assert/strict";
import { cwdA, dirA, line } from "./paths.mjs";
import { getForge } from "./forge.mjs";
import { codeLine, decodeCode, makeEnv, sh } from "./cli.mjs";

// 0.1 PC용 평문 바통 자리표시인지. 컴퓨터 이름이 들어 있으면 안 된다.
export function assertStub(buf) {
  const b = JSON.parse(buf.toString("utf8"));
  assert.equal(b.stub, true, "평문 바통이 자리표시가 아님");
  assert.ok(!/pc[A-Z]/.test(buf.toString("utf8")), "자리표시에 컴퓨터 이름이 있음");
  return b;
}

// 저장소 안의 파일을 그대로 (경로 → 내용). 암호화·정리 여부를 확인할 때 쓴다.
export function storeAccess(backend, store) {
  const repo = () => getForge().repos.get("me/tensei-sessions");
  const files = () =>
    backend === "folder"
      ? new Map(
          fs.readdirSync(store, { recursive: true })
            .map((f) => f.replaceAll("\\", "/"))
            .filter((f) => fs.statSync(path.join(store, f)).isFile())
            .map((f) => [f, fs.readFileSync(path.join(store, f))]),
        )
      : new Map(repo().files);
  const write = (k, buf) => {
    if (backend !== "folder") return repo().files.set(k, buf);
    fs.mkdirSync(path.dirname(path.join(store, k)), { recursive: true });
    fs.writeFileSync(path.join(store, k), buf);
  };
  const remove = (k) => (backend === "folder" ? fs.rmSync(path.join(store, k), { force: true }) : repo().files.delete(k));
  const snapshot = () => JSON.stringify([...files()].map(([k, v]) => [k, crypto.createHash("sha256").update(v).digest("hex")]).sort());
  return { files, write, remove, snapshot };
}

// 처음 PC(pcA)를 만들고, 연결 코드로 pcB 를 붙인다. 반환: { T, A, B, run, raw, key }
export async function twoPcs(backend, name) {
  const T = fs.mkdtempSync(path.join(os.tmpdir(), `tensei-${name}-`));
  const A = makeEnv(T, "A"), B = makeEnv(T, "B");
  const run = (E, ...args) => sh("tensei.mjs", args, E);
  await run(A, "init", "--machine", "pcA", "--backend", backend, "--repo", "tensei-sessions");
  const code = codeLine(await run(A, "link"));
  await sh("tensei.mjs", ["join", "--machine", "pcB"], { ...B, TENSEI_CONNECT: code });
  return { T, A, B, run, raw: storeAccess(backend, null), key: decodeCode(code).key };
}

// 대화 기록 파일 하나를 만든다 (cwdA 의 세션)
export function transcript(E, id, text) {
  const f = path.join(E.TENSEI_CLAUDE_HOME, "projects", dirA, `${id}.jsonl`);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, line({ type: "user", message: { role: "user", content: text }, cwd: cwdA }));
  return { session_id: id, transcript_path: f, cwd: cwdA };
}
export const say = (input, text) => fs.appendFileSync(input.transcript_path, line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } }));

// 0.2 초기와 같은 압축하지 않은 조각(.part.enc)을 저장소에 직접 만든다.
export function sealLegacy(key, buf) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", crypto.scryptSync(key, salt, 32), iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([Buffer.from("TNS1"), salt, iv, c.getAuthTag(), body]);
}

// 암호문(TNS1)을 키로 푼다 (삭제 기록에 무엇이 들었는지 확인하려고).
export function openSealed(key, buf) {
  assert.equal(buf.subarray(0, 4).toString(), "TNS1");
  const salt = buf.subarray(4, 20), iv = buf.subarray(20, 32), tag = buf.subarray(32, 48);
  const d = crypto.createDecipheriv("aes-256-gcm", crypto.scryptSync(key, salt, 32), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(buf.subarray(48)), d.final()]);
}
