// folder 저장소: Syncthing, NAS, 드라이브 폴더
// lib/stores.mjs 에서 나눈 파일. 전체 구조는 lib/stores.mjs 머리말 참고.

import fs from "node:fs";
import path from "node:path";
import { coded } from "../errors.mjs";
import { runBatch } from "./batch.mjs";
import { sleep } from "./http.mjs";

/** @typedef {import("../types.mjs").Store} Store */
/** @typedef {import("../types.mjs").BatchOptions} BatchOptions */

// ---------- folder: Syncthing, NAS, 드라이브 폴더 ----------

// 파일 쓰기 오류를 사용자가 알아볼 수 있는 오류로 (Node 의 날 문구 대신).
const BUSY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

const RENAME_WAITS = [50, 100, 200, 300, 400]; // 모두 합쳐 1초쯤 (graceful-fs 처럼)

function fsError(e, store) {
  if (["EACCES", "EPERM", "EROFS"].includes(e?.code)) return coded("FOLDER_NOT_WRITABLE", "err.folderNotWritable", { path: store });
  if (["ENOENT", "ENODEV", "EINVAL", "ENOTDIR", "EIO", "ENXIO"].includes(e?.code)) return coded("FOLDER_UNREACHABLE", "err.folderUnreachable", { path: store });
  return e;
}

// 테스트가 rename 실패(동기화 프로그램이 파일을 잡고 있는 경우)를 흉내 낼 수 있게 한 곳에 둔다.
export const folderOps = { rename: (a, b) => fs.renameSync(a, b) };

/**
 * @param {{ store?: string | null }} cfg
 * @returns {Store}
 */
export function folderStore({ store }) {
  const abs = (k) => path.join(store, ...k.split("/"));
  return {
    kind: "folder",
    label: store,
    async ensure({ create = true } = {}) {
      let st = null;
      try {
        st = fs.statSync(store);
      } catch (e) {
        if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw fsError(e, store);
      }
      // 파일(오타 난 경로, OneDrive 의 자리 표시 파일 등)이면 빈 저장소처럼 보이다가 쓸 때 날 오류가 난다. 여기서 막는다.
      if (st && !st.isDirectory()) throw coded("FOLDER_NOT_DIR", "err.folderNotDir", { path: store });
      const existed = !!st;
      if (!existed) {
        if (!create) throw coded("FOLDER_NOT_FOUND", "err.folderNotFound", { path: store });
        // 마지막 한 단계만 만든다. 연결이 끊긴 NAS·외장 드라이브의 자리(/Volumes/NAS, /mnt/nas, 빠진 E:\)에
        // 로컬 폴더를 통째로 만들면 백업이 동기화되지 않은 채 이 PC에만 쌓인다.
        const parent = path.dirname(store);
        if (!fs.existsSync(parent)) {
          const root = path.dirname(parent) === parent;
          throw coded(root ? "FOLDER_UNREACHABLE" : "FOLDER_PARENT_MISSING", root ? "err.folderUnreachable" : "err.folderParentMissing", { path: store });
        }
        try {
          fs.mkdirSync(store);
        } catch (e) {
          if (e.code !== "EEXIST") throw fsError(e, store);
        }
      }
      // 쓸 수 있는지 미리 본다 (설정 도중이 아니라 여기서 알리려고). 이름에 .tmp- 가 있어 목록에는 보이지 않는다.
      const probe = path.join(store, `.tensei-probe.tmp-${process.pid}`);
      try {
        fs.writeFileSync(probe, "");
        fs.rmSync(probe, { force: true });
      } catch (e) {
        throw fsError(e, store);
      }
      return existed ? "exists" : "created";
    },
    async read(k) {
      try {
        return fs.readFileSync(abs(k));
      } catch {
        return null;
      }
    },
    async write(k, buf) {
      const f = abs(k);
      // 동기화 프로그램이 반쯤 쓴 파일을 올리지 않도록 임시 파일 → rename.
      const tmp = `${f}.tmp-${process.pid}`;
      try {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(tmp, buf);
      } catch (e) {
        fs.rmSync(tmp, { force: true });
        throw fsError(e, store);
      }
      // Windows 에서 Dropbox·OneDrive·백신이 대상 파일을 잠깐 잡고 있으면 rename 이 EPERM/EBUSY 로 실패한다.
      // 잠깐씩 기다리며 다시 한다. 끝내 안 되면 임시 파일을 지운다 (동기화 폴더에 남아 모든 PC로 퍼지지 않게).
      for (let attempt = 0; ; attempt++) {
        try {
          folderOps.rename(tmp, f);
          return;
        } catch (e) {
          if (BUSY_CODES.has(e.code) && attempt < RENAME_WAITS.length) {
            await sleep(RENAME_WAITS[attempt]);
            continue;
          }
          fs.rmSync(tmp, { force: true });
          if (BUSY_CODES.has(e.code)) throw coded("FOLDER_BUSY", "err.folderBusy", { path: f });
          throw fsError(e, store);
        }
      }
    },
    async remove(k) {
      fs.rmSync(abs(k), { force: true });
      // 비게 된 폴더도 치운다 (세션·컴퓨터를 지운 뒤 빈 machines/<이름>/ 이 컴퓨터 목록에 남지 않게). Git 저장소에는 빈 폴더가 없다.
      const top = path.resolve(store) + path.sep;
      for (let d = path.dirname(abs(k)); d.startsWith(top); d = path.dirname(d)) {
        try {
          fs.rmdirSync(d); // 비어 있을 때만 지워진다
        } catch {
          break;
        }
      }
    },
    async list(dir) {
      try {
        return fs.readdirSync(abs(dir)).filter((n) => !n.includes(".tmp-"));
      } catch {
        return [];
      }
    },
    async listAll(prefix) {
      const out = [];
      const walk = (rel) => {
        let ents;
        try {
          ents = fs.readdirSync(abs(rel), { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of ents) {
          if (e.name.includes(".tmp-")) continue;
          if (e.isDirectory()) walk(`${rel}/${e.name}`);
          else if (e.isFile()) out.push(`${rel}/${e.name}`);
        }
      };
      walk(prefix);
      return out;
    },
    // 폴더 안 파일 크기의 합 (임시 파일 포함. 동기화 프로그램의 숨은 폴더는 따로 재지 않는다)
    async size() {
      let total = 0;
      const walk = (d) => {
        let ents;
        try {
          ents = fs.readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of ents) {
          const f = path.join(d, e.name);
          if (e.isDirectory()) walk(f);
          else if (e.isFile()) {
            try {
              total += fs.statSync(f).size;
            } catch {
              /* 그 사이 지워진 파일 */
            }
          }
        }
      };
      walk(store);
      return total;
    },
    // 폴더는 커밋이 없다. 쓰기는 바로 하고, 지우기는 commit 때 (쓰기가 모두 끝난 뒤) 한다.
    // 쓰기가 바로 저장소에 닿으므로 beforeCommit(키 표식 확인)을 파일마다 쓰기 전에, 그리고 commit 때 한 번 더 한다.
    // 키가 바뀌었으면(KEY_CHANGED) 이 묶음이 이미 쓴 파일을 지운다. 다른 PC가 키를 바꾸고 예전 위치를 비운 뒤에
    // 예전 키(또는 암호화 없이)로 쓴 대화가 남지 않게 하려는 것이다. 위치(root)가 바뀌었으므로 진행 상황의
    // '올려 둔 조각'도 다음 실행에서 처음부터 다시 정한다.
    /** @param {BatchOptions} [opts] */
    batch({ onLanded, beforeCommit } = {}) {
      const removes = [];
      const written = [];
      const check = async () => {
        try {
          await beforeCommit?.();
        } catch (e) {
          if (e?.code === "KEY_CHANGED") for (const k of written.splice(0)) await this.remove(k).catch(() => {});
          throw e;
        }
      };
      return {
        put: async (k, buf, tag) => {
          await check();
          await this.write(k, buf);
          written.push(k);
          onLanded?.(tag, {});
        },
        reuse() {},
        remove: (k) => void removes.push(k),
        // 옮기기: 지금 새 자리에 복사해 두고, 예전 자리는 commit 때 (다른 지우기와 함께) 지운다.
        // 그 사이 예전 파일이 없어졌거나 새 자리에 이미 파일이 있으면 STORE_CHANGED (부른 쪽이 처음부터 다시 한다).
        move: async (from, to) => {
          await check();
          const buf = await this.read(from);
          if (!buf || fs.existsSync(abs(to))) throw coded("STORE_CHANGED", "err.storeChanged");
          await this.write(to, buf);
          written.push(to);
          removes.push(from);
        },
        flush: async () => {},
        commit: async () => {
          await check();
          for (const k of removes.splice(0)) await this.remove(k);
          written.length = 0;
        },
      };
    },
    writeBatch(ops, message) {
      return runBatch(this, ops, message);
    },
  };
}
