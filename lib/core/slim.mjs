// 올리기 전에 대화 기록 덜어 내기
// lib/core.mjs 에서 나눈 파일. 전체 구조는 lib/core.mjs 머리말 참고.
//
// tensei 는 대화를 다른 PC에서 '이어 가는' 도구다. 대화를 원본 그대로 보관하는 백업이 아니다.
// 큰 세션의 대부분은 맥락을 잇는 데 필요 없는 것이 차지한다 (127MB 세션을 재 보니 약 60%가 스크린샷).
//   - 이미지·PDF (base64): 브라우저·시뮬레이터 스크린샷 등. 글자 자리표시로 바꾼다.
//     Claude 는 '여기 그림이 있었다'는 것만 알고 이어 간다. 필요하면 다시 찍으면 된다.
//   - toolUseResult: 도구 결과를 화면에 그리려고 Claude Code 가 한 번 더 적어 두는 사본.
//     모델이 보는 결과는 message 안에 따로 있으므로, 큰 것(SLIM_RESULT_MAX 넘는 것)만 뺀다.
//
// 지켜야 할 것: 같은 줄은 언제나 같은 결과로 바뀐다 (줄 하나만 보고 정한다. 앞뒤 줄·몇 번째 그림인지 보지 않는다).
// 대화 기록은 끝에 줄이 붙기만 하므로, 덜어 낸 결과도 끝에만 붙는다. 그래서 조각을 나누는 위치(256KB 마다)가
// 그대로 유지되고, 백업할 때마다 바뀐 마지막 조각만 다시 올리는 방식(lib/core/push.mjs)이 그대로 맞는다.
// 아직 줄바꿈으로 끝나지 않은 마지막 줄(쓰는 중일 수 있다)은 건드리지 않는다.
// 바꿀 것이 없는 줄은 읽지도 다시 쓰지도 않고 바이트 그대로 둔다.

export const SLIM_RESULT_MAX = 4 * 1024;

const NL = 0x0a;

// 이 문자열이 있는 줄만 열어 본다 (나머지 줄은 그대로 둔다)
const MAY_HAVE_MEDIA = '"base64"';
const MAY_HAVE_RESULT = '"toolUseResult"';

// 그림·문서 블록이면 자리표시 글자 블록으로
function placeholder(block) {
  const src = block.source;
  const kb = Math.round(((typeof src.data === "string" ? src.data.length : 0) * 3) / 4 / 1024);
  const kind = block.type === "image" ? "image" : "document";
  const media = typeof src.media_type === "string" ? src.media_type.replace(/^[a-z]+\//, "") : "";
  return { type: "text", text: `[tensei: ${kind} omitted${media ? ` (${media}, ${kb} KB)` : ` (${kb} KB)`}]` };
}

const isMedia = (v) => v && typeof v === "object" && (v.type === "image" || v.type === "document") && v.source?.type === "base64";

// 배열·객체 안의 그림을 모두 자리표시로 바꾼다. 바꾼 것이 있으면 true.
function dropMedia(v) {
  let changed = false;
  const keys = Array.isArray(v) ? v.keys() : Object.keys(v);
  for (const k of keys) {
    if (isMedia(v[k])) {
      v[k] = placeholder(v[k]);
      changed = true;
    } else if (v[k] && typeof v[k] === "object") changed = dropMedia(v[k]) || changed;
  }
  return changed;
}

// 줄 하나 (줄바꿈 없이). 바꿀 것이 없으면 null.
export function slimLine(line) {
  const media = line.includes(MAY_HAVE_MEDIA);
  const result = line.length > SLIM_RESULT_MAX && line.includes(MAY_HAVE_RESULT);
  if (!media && !result) return null;
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  let changed = false;
  if (o.toolUseResult !== undefined && JSON.stringify(o.toolUseResult).length > SLIM_RESULT_MAX) {
    delete o.toolUseResult;
    changed = true;
  }
  if (media) changed = dropMedia(o) || changed;
  return changed ? JSON.stringify(o) : null;
}

// 대화 기록 전체 (Buffer) → 덜어 낸 Buffer. 바뀐 줄이 없으면 받은 것을 그대로 돌려준다.
export function slimTranscript(buf) {
  const end = buf.lastIndexOf(NL) + 1; // 줄바꿈으로 끝난 데까지만 손댄다
  if (!end) return buf;
  const out = [];
  let start = 0;
  let keepFrom = 0; // 아직 out 에 넣지 않은, 그대로 둘 구간의 시작
  while (start < end) {
    const nl = buf.indexOf(NL, start);
    const lineBuf = buf.subarray(start, nl);
    // 바이트에서 먼저 걸러 낸다 (대부분의 줄은 문자열로 바꾸지도 않는다)
    if (lineBuf.includes(MAY_HAVE_MEDIA) || (lineBuf.length > SLIM_RESULT_MAX && lineBuf.includes(MAY_HAVE_RESULT))) {
      const slim = slimLine(lineBuf.toString("utf8"));
      if (slim !== null) {
        if (keepFrom < start) out.push(buf.subarray(keepFrom, start));
        out.push(Buffer.from(slim + "\n", "utf8"));
        keepFrom = nl + 1;
      }
    }
    start = nl + 1;
  }
  if (!out.length) return buf;
  out.push(buf.subarray(keepFrom));
  return Buffer.concat(out);
}
