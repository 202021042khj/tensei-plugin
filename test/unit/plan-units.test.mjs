import "../helpers/unit-env.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { ok } from "../helpers/ok.mjs";

// 메시지 언어는 한국어로 고정한다 (i18n.test.mjs 의 '메시지 언어' 에서만 바꿔 본다).
process.env.TENSEI_LANG = "ko";
// ---------- 올릴 파일 정하기 (planUnits): 묶음·낱 조각, 이어 붙은 끝부분, 새로 찬 묶음, 예전 형식에서 옮기기 ----------
test("올릴 파일 정하기 (planUnits)", async () => {
  const { planUnits, CHUNK, PACK, FORMAT } = await import("../../lib/core.mjs");
  const { hash } = await import("../../lib/core/format.mjs");
  // 조각은 길이만 본다 (내용은 해시로 대신한다)
  const parts = (n, tail) => Array.from({ length: n }, (_, i) => /** @type {Buffer} */ (/** @type {any} */ ({ length: i === n - 1 && tail !== undefined ? tail : CHUNK })));
  const hs = (n, tag = "") => Array.from({ length: n }, (_, i) => `h${i}${tag}`);
  const keys = (r) => r.need.map((u) => u.key);
  const packHash = (h, g) => hash(Buffer.from(h.slice(g * PACK, g * PACK + PACK).join(",")));

  // 1. 새 세션 (지난 기록 없음): 묶음이 차지 않으면 낱 조각 모두, 원문 크기 그대로
  let r = planUnits(parts(3, 100), hs(3), null);
  assert.equal(r.packed, 0);
  assert.deepEqual(r.committedHashes, []);
  assert.deepEqual(keys(r), ["s0", "s1", "s2"]);
  assert.deepEqual(r.need.map((u) => [u.chunks, u.raw]), [[[0], CHUNK], [[1], CHUNK], [[2], 100]]);
  assert.deepEqual(r.unitHash, { s0: "h0", s1: "h1", s2: "h2" });

  // 새 세션인데 다 찬 조각이 16개를 넘으면 앞 16개는 묶음 하나로
  r = planUnits(parts(PACK + 2, 7), hs(PACK + 2), undefined);
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0", `s${PACK}`, `s${PACK + 1}`]);
  assert.deepEqual(r.need[0].chunks, Array.from({ length: PACK }, (_, i) => i));
  assert.equal(r.need[0].raw, PACK * CHUNK);
  assert.equal(r.unitHash.p0, packHash(hs(PACK + 2), 0));
  assert.ok(!("s0" in r.unitHash), "묶음에 들어간 낱 조각이 남음");

  // 조각이 정확히 16개 다 차 있으면 (끝부분 없음) 묶음 하나뿐
  r = planUnits(parts(PACK), hs(PACK), null);
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0"]);
  ok("planUnits: 새 세션 — 낱 조각 모두, 다 찬 16개는 묶음 하나로 (묶음 해시는 조각 해시들의 해시)");

  // 2. 끝에 이어 붙음: 바뀐 마지막 조각과 새 조각만
  r = planUnits(parts(4, 50), hs(4), { fmt: FORMAT, packed: 0, hashes: ["h0", "h1", "h2-old"] });
  assert.deepEqual(keys(r), ["s2", "s3"]);
  assert.deepEqual(r.committedHashes, ["h0", "h1", "h2-old"]);
  // 아무것도 안 바뀌었으면 올릴 것이 없다
  r = planUnits(parts(4, 50), hs(4), { fmt: FORMAT, packed: 0, hashes: hs(4) });
  assert.deepEqual(keys(r), []);
  // 이미 묶음이 있고 끝부분만 바뀜: 묶음은 다시 올리지 않는다
  const h17 = hs(PACK + 1);
  r = planUnits(parts(PACK + 1, 9), h17, { fmt: FORMAT, packed: 1, hashes: [...h17.slice(0, PACK), "old"] });
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), [`s${PACK}`]);
  ok("planUnits: 이어 붙은 끝부분 — 바뀐 마지막 조각과 새 조각만, 이미 올린 묶음은 그대로");

  // 3. 새로 찬 묶음: 지난번엔 낱 조각이던 0~15 가 이번에 묶음 하나가 된다 (해시가 같아도 묶음은 올린다)
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: 0, hashes: h17.slice(0, PACK) });
  assert.equal(r.packed, 1);
  assert.deepEqual(keys(r), ["p0", `s${PACK}`]);
  // 묶음 안 조각 하나가 바뀌었으면 (드묾) 그 묶음을 다시 올린다
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: 1, hashes: h17.map((h, i) => (i === 3 ? "changed" : h)) });
  assert.deepEqual(keys(r), ["p0"]);
  // 두 번째 묶음이 새로 참
  const h33 = hs(2 * PACK + 1);
  r = planUnits(parts(2 * PACK + 1, 1), h33, { fmt: FORMAT, packed: 1, hashes: h33.slice(0, 2 * PACK) });
  assert.equal(r.packed, 2);
  assert.deepEqual(keys(r), ["p1", `s${2 * PACK}`]);
  assert.equal(r.unitHash.p1, packHash(h33, 1));
  ok("planUnits: 새로 찬 묶음 — 그 묶음과 새 끝부분만, 묶음 안 조각이 바뀌면 그 묶음을 다시");

  // 4. 예전 형식에서 옮기기
  // "br" (0.4 까지, 묶음 없음): 해시가 같은 낱 조각은 그대로 두고, 다 찬 16개는 묶음으로 새로 올린다
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: "br", hashes: h17 });
  assert.deepEqual(r.committedHashes, h17);
  assert.deepEqual(keys(r), ["p0"]);
  r = planUnits(parts(3, 10), hs(3), { fmt: "br", packed: 5, hashes: hs(3) });
  assert.deepEqual(keys(r), [], "br 형식의 packed 는 보지 않아야 함");
  // ".part" (0.1·0.2 초기, 압축 없음, fmt 없음): 지난 기록과 견주지 않고 모두 새 형식으로
  r = planUnits(parts(3, 10), hs(3), { hashes: hs(3) });
  assert.deepEqual(r.committedHashes, []);
  assert.deepEqual(keys(r), ["s0", "s1", "s2"]);
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: "part", packed: 1, hashes: h17 });
  assert.deepEqual(keys(r), ["p0", `s${PACK}`]);
  // 지난 기록의 packed 가 이상한 값이면 0 으로 (묶음을 다시 올린다)
  r = planUnits(parts(PACK + 1, 10), h17, { fmt: FORMAT, packed: "x", hashes: h17 });
  assert.deepEqual(keys(r), ["p0"]);
  ok("planUnits: 예전 형식에서 옮기기 — br 은 같은 낱 조각을 두고 묶음만, .part 는 모두 새로, 이상한 packed 는 0");
});
