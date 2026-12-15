// 여러 파일 쓰기·지우기를 커밋으로 묶기
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.



// ---------- 묶어 쓰기 ----------
//
// const b = store.batch({ message, onLanded, beforeCommit })
//   beforeCommit(): 저장소에 커밋하기 직전마다 부른다 (GitLab 은 중간 커밋 때도, GitHub 은 그 사이 다른 PC가 커밋해 다시 만들 때도).
//       던지면 그 커밋은 보내지 않는다. 백업은 여기서 키 표식이 그대로인지(올리는 사이 키가 바뀌었으면 예전 키로 쓰지 않고 멈춘다),
//       읽어 둔 인덱스·삭제 기록을 그 사이 다른 PC가 바꾸지 않았는지(바꿨으면 STORE_CHANGED 로 처음부터 다시) 확인한다.
//   await b.put(path, buf, tag)   파일 하나를 쓴다. 저장소에 올라가면(landed) onLanded(tag, info) 를 부른다.
//       GitHub: git blob 을 바로 만든다 (info.blob = blob sha). 트리·커밋은 b.commit() 때 한 번만.
//               blob 은 커밋 전에도 저장소에 남으므로, 끊겼다 다시 할 때 b.reuse 로 다시 쓸 수 있다.
//       GitLab: 모아 두었다가, 다음 파일을 더하면 BATCH_BYTES 를 넘을 때 먼저 그만큼 커밋한다 (그때 onLanded).
//               나머지는 b.commit() 때 한 커밋으로.
//       folder: 바로 쓴다.
//   b.reuse(path, info)   예전 실행에서 올려 둔 것을 이번 커밋에 넣는다 (GitHub 만 할 일이 있다)
//   b.remove(path, { known })   지우기. known 이 아니면 있는지 확인해 있는 것만 지운다.
//   await b.move(from, to)      파일을 내용 그대로 다른 이름으로 옮긴다 (PC 이름 바꾸기). 내용을 다시 올리지 않는다.
//       GitHub: commit 때 바탕 트리에서 from 의 blob 을 찾아 to 에 두고 from 을 지운다 (같은 커밋).
//       GitLab: commit 의 move 동작 하나. folder: 바로 복사하고, from 은 commit 때 지운다.
//       from 이 없거나(그 사이 지워짐) to 가 이미 있으면 STORE_CHANGED (부른 쪽이 처음부터 다시).
//   await b.flush()       예약한 쓰기가 모두 올라갈 때까지 기다린다
//   await b.commit()      남은 것을 커밋 하나로 보낸다
//   onCommit({ sha, branch, files, removed, intermediate }): 커밋이 저장소에 들어갈 때마다 (sha 는 앞 7자리. 폴더는 부르지 않는다)
//       intermediate: 마지막 커밋 전에 나눠 보낸 커밋 (GitHub 은 파일이 COMMIT_FILES 개 쌓일 때마다, GitLab 은 BATCH_BYTES 마다)
// store.batch({ ..., atomic: true }): GitLab 도 중간에 나눠 커밋하지 않고 모두 commit 때 커밋 하나로 보낸다
//   (작은 파일 몇 개만 쓰고 나머지는 옮기기인 PC 이름 바꾸기용. GitHub 은 늘 커밋 하나, 폴더는 커밋이 없다).

// BATCH_BYTES (GitLab 중간 커밋 크기)는 lib/env.mjs 의 batchBytes() (TENSEI_BATCH_BYTES, 기본 4MB) 로 묶을 때마다 읽는다.

// COMMIT_FILES: GitHub 커밋 하나에 넣는 새 파일 수 (lib/env.mjs 의 commitFiles(), TENSEI_COMMIT_FILES, 기본 100).
// 넘으면 그때까지 올린 파일을 먼저 커밋한다 (트리 하나가 너무 크면 GitHub 이 502 로 실패한다).
// 인덱스(세션 목록)는 늘 마지막 커밋에서만 바뀌므로, 나눠 보낸 커밋의 파일은 그 전까지 아무도 읽지 않는다.

export const short = (sha) => (sha ? String(sha).slice(0, 7) : "");

/**
 * @param {import("../types.mjs").Store} store
 * @param {import("../types.mjs").StoreOp[]} ops
 * @param {string} [message]
 * @returns {Promise<void>}
 */
export async function runBatch(store, ops, message) {
  const b = store.batch({ message });
  for (const op of ops) {
    if (op.remove) b.remove(op.path, { known: op.known });
    else await b.put(op.path, op.buf);
  }
  await b.commit();
}

// 동시에 보내는 요청 수 제한
export function limiter(n) {
  let active = 0;
  const waiting = [];
  return {
    async acquire() {
      while (active >= n) await new Promise((r) => waiting.push(r));
      active++;
    },
    release() {
      active--;
      waiting.shift()?.();
    },
  };
}

// 커밋 메시지 기본값. 파일 경로(컴퓨터 이름·세션 ID)를 넣지 않는다.
export const SYNC_MESSAGE = "tensei: sync";
