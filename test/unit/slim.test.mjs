import "../helpers/unit-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

// ---------- 올리기 전에 덜어 내기 (slimTranscript): 그림 → 자리표시, 큰 toolUseResult 빼기, 이어 붙어도 앞부분은 그대로 ----------
test("올리기 전에 덜어 내기 (slimTranscript)", async () => {
  const { slimTranscript, slimLine, SLIM_RESULT_MAX } = await import("../../lib/core.mjs");
  const img = { type: "image", source: { type: "base64", media_type: "image/png", data: "A".repeat(4096) } };
  const shot = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: [img] }] }, toolUseResult: [img] };
  const big = { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] }, toolUseResult: { stdout: "x".repeat(SLIM_RESULT_MAX + 10) } };
  const small = { type: "user", message: { role: "user", content: "안녕" }, toolUseResult: { stdout: "short" } };
  const lines = [small, shot, big].map((o) => JSON.stringify(o));

  // 바꿀 것이 없는 줄은 null (그대로 둔다)
  assert.equal(slimLine(lines[0]), null);
  // 그림은 자리표시 글자로, toolUseResult 사본(그림이 들어 있어 큼)은 빠진다
  const s1 = JSON.parse(/** @type {string} */ (slimLine(lines[1])));
  assert.equal(s1.toolUseResult, undefined);
  assert.deepEqual(s1.message.content[0].content, [{ type: "text", text: "[tensei: image omitted (png, 3 KB)]" }]);
  assert.equal(s1.message.content[0].tool_use_id, "t1");
  // 큰 toolUseResult 만 빠지고 나머지는 그대로
  const s2 = JSON.parse(/** @type {string} */ (slimLine(lines[2])));
  assert.equal(s2.toolUseResult, undefined);
  assert.deepEqual(s2.message, big.message);

  // 바뀐 줄이 없으면 받은 Buffer 그대로
  const plain = Buffer.from(lines[0] + "\n");
  assert.equal(slimTranscript(plain), plain);

  // 줄 수는 그대로, 쓰는 중인 마지막 줄(줄바꿈 없음)은 건드리지 않는다
  const raw = Buffer.from(lines.join("\n") + "\n" + lines[1]);
  const out = slimTranscript(raw).toString("utf8");
  const outLines = out.split("\n");
  assert.equal(outLines.length, 4);
  assert.equal(outLines[0], lines[0]);
  assert.equal(outLines[3], lines[1]);
  assert.ok(!outLines[1].includes('"base64"'));

  // 이어 붙어도 앞부분 결과는 같다 (조각 위치가 유지된다)
  const head = slimTranscript(Buffer.from(lines.slice(0, 2).join("\n") + "\n"));
  const all = slimTranscript(Buffer.from(lines.join("\n") + "\n"));
  assert.ok(all.subarray(0, head.length).equals(head));
});
