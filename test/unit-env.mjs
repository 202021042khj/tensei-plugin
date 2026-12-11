// 단위 테스트가 이 PC의 진짜 ~/.tensei (키·토큰·설정)를 읽거나 쓰지 않게, lib/ 를 불러오기 전에 임시 폴더를 쓰게 한다.
// lib/local.mjs 의 HOME 은 불러올 때 정해지므로, test/unit.mjs 의 맨 첫 import 여야 한다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-home-"));
process.env.TENSEI_HOME = path.join(home, ".tensei");
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
