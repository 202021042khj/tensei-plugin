// 저장소 안의 경로와 조각 형식 (낱 조각·묶음, 압축)
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.

import zlib from "node:zlib";
import crypto from "node:crypto";
import { coded } from "../errors.mjs";
import { isRemote } from "./config.mjs";
import { encrypt, getFile } from "./keys.mjs";

export const CHUNK = 256 * 1024;

export const at = (root, k) => (root ? `${root}/${k}` : k);

export const indexRel = (m) => `machines/${m}/index.json`;

export const partRel = (m, id, i) => `machines/${m}/sessions/${id}/${String(i).padStart(4, "0")}.part`;

export const batonRel = (id) => `batons/${id}.json`;

export const indexKey = (root, m) => at(root, indexRel(m));

export const partKey = (root, m, id, i) => at(root, partRel(m, id, i));

export const batonKey = (root, id) => at(root, batonRel(id));

// ---------- 조각 형식 ----------
//
// "br": 조각(원문 256KB)마다 brotli 로 압축한 뒤 암호화한다. 암호화는 늘 마지막 단계다 (압축 → 암호화).
//   이름은 0000.br(.enc) 이고, 인덱스의 세션 정보에 chunkFormat: "br" 을 적는다.
// 표시가 없는 세션은 예전(0.1, 0.2 초기) 형식: 압축하지 않은 0000.part(.enc). 그대로 읽는다.
// 이름을 달리 한 까닭: 예전 tensei 는 압축된 조각을 원문으로 잘못 이어 붙이지 않고 '조각이 없다'고 멈춘다.
// 조각은 원문 기준 고정 위치(256KB 마다)로 나누므로, 대화가 이어지면 여전히 마지막 조각만 바뀐다.
// 예전 형식 세션을 이 PC가 다시 올릴 때는 새 형식으로 모두 올리고, 같은 커밋에서 예전 조각을 지운다.
//
// "brp" (0.5~): 조각 나누기와 위치는 "br" 과 같다. 다만 앞에서부터 다 찬 조각 16개(원문 4MB)씩을 묶음 파일
//   p0000.br(.enc) 하나로 압축해 올린다 (묶음 g 는 조각 16g ~ 16g+15). 묶음이 차지 않은 끝부분은 "br" 처럼 조각마다 0048.br.
//   인덱스의 세션 정보에 chunkFormat: "brp", packed: 묶음 수 를 적는다.
//   왜: GitHub 은 파일 하나마다 요청 하나라, 큰 세션(수백 MB)을 처음 올리면 요청이 수천 개가 되어 요청 한도에 걸린다.
//   묶으면 요청이 1/16 로 준다. 끝부분은 여전히 256KB 조각이라, 대화가 이어질 때 다시 올리는 양(이력에 쌓이는 양)은 그대로다.
//   묶음이 새로 차면 그 묶음을 올리고, 같은 커밋에서 그 자리의 낱 조각 16개를 지운다.
//   예전 tensei 는 "brp" 를 모르는 형식으로 보고 '조각이 없다'고 멈춘다 (잘못 이어 붙이지 않는다).
export const FORMAT = "brp";

const BR = "br";

export const PACK = 16;

export const brRel = (m, id, i) => `machines/${m}/sessions/${id}/${String(i).padStart(4, "0")}.br`;

export const packRel = (m, id, g) => `machines/${m}/sessions/${id}/p${String(g).padStart(4, "0")}.br`;

// 세션 정보(인덱스)의 묶음 수 (묶음이 없는 형식이면 0)
export const packedOf = (meta) => (meta?.chunkFormat === FORMAT ? Math.max(0, Number(meta.packed) || 0) : 0);

// 조각 파일이 압축된 형식인지 ("br", "brp")
export const brotliFormat = (f) => f === FORMAT || f === BR;

// 세션 하나의 조각 파일들 (저장소 안 상대 경로, 읽는 순서대로). 키 교체가 그대로 옮길 때 쓴다.
export function sessionFileRels(m, s) {
  const out = [];
  const P = packedOf(s);
  for (let g = 0; g < P; g++) out.push(packRel(m, s.sessionId, g));
  for (let i = P * PACK; i < s.parts; i++) out.push((brotliFormat(s.chunkFormat) ? brRel : partRel)(m, s.sessionId, i));
  return out;
}

function pack(raw) {
  const z = zlib.constants;
  return zlib.brotliCompressSync(raw, { params: { [z.BROTLI_PARAM_MODE]: z.BROTLI_MODE_TEXT, [z.BROTLI_PARAM_QUALITY]: 5, [z.BROTLI_PARAM_SIZE_HINT]: raw.length } });
}

// max: 풀었을 때의 최대 크기 (조각은 256KB, 묶음은 4MB). 그보다 크게 풀리면 깨진 파일로 본다.
function unpack(buf, max = CHUNK) {
  try {
    return zlib.brotliDecompressSync(buf, { maxOutputLength: max });
  } catch {
    throw coded("CHUNK_CORRUPT", "err.chunkCorrupt");
  }
}

function needKey(cfg) {
  if (isRemote(cfg) && !cfg.key) throw coded("KEY_REQUIRED", "err.keyRequired");
}

// 저장소에 둘 모양으로: 조각은 압축 → 암호화, 그 밖(인덱스·바통)은 암호화만.
export function sealChunk(cfg, raw) {
  needKey(cfg);
  return cfg.key ? encrypt(pack(raw), cfg.key) : pack(raw);
}

export function sealFile(cfg, buf) {
  needKey(cfg);
  return cfg.key ? encrypt(buf, cfg.key) : buf;
}

// 조각 i 를 원문으로 읽는다. 없으면 null.
// packs: 묶음을 한 번만 받도록 읽은 묶음을 담아 두는 Map (한 번의 읽기 작업 동안 같은 것을 넘긴다)
export async function readChunk(cfg, store, root, machine, meta, i, packs = new Map()) {
  const g = Math.floor(i / PACK);
  if (g < packedOf(meta)) {
    if (!packs.has(g)) {
      packs.set(
        g,
        getFile(cfg, store, at(root, packRel(machine, meta.sessionId, g))).then((b) => b && unpack(b, PACK * CHUNK)),
      );
    }
    const all = await packs.get(g);
    if (!all) return null;
    const off = (i - g * PACK) * CHUNK;
    // 묶음은 다 찬 조각만 담으므로 정확히 4MB 다. 모자라면 깨진 파일로 본다.
    if (all.length < PACK * CHUNK) throw coded("CHUNK_CORRUPT", "err.chunkCorrupt");
    return all.subarray(off, off + CHUNK);
  }
  if (brotliFormat(meta.chunkFormat)) {
    const b = await getFile(cfg, store, at(root, brRel(machine, meta.sessionId, i)));
    return b && unpack(b);
  }
  return getFile(cfg, store, partKey(root, machine, meta.sessionId, i));
}

// 여러 개를 동시에 n 개까지 (GitHub 은 파일 하나 읽는 데 요청이 둘이라, 큰 세션을 차례로 읽으면 오래 걸린다)
export async function mapPool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

export function chunksOf(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i += CHUNK) out.push(buf.subarray(i, i + CHUNK));
  if (!out.length) out.push(Buffer.alloc(0));
  return out;
}

export const hash = (b) => crypto.createHash("sha256").update(b).digest("hex");
