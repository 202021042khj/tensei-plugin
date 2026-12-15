// 단위 테스트가 이 PC의 진짜 ~/.tensei (키·토큰·설정)를 읽거나 쓰지 않게, lib/ 를 불러오기 전에 임시 폴더를 쓰게 한다.
// lib/ 는 TENSEI_HOME 을 부를 때마다 읽지만(lib/env.mjs), 어떤 테스트 코드도 진짜 HOME 을 건드리지 않도록
// test/unit/*.test.mjs 의 맨 첫 import 로 둔다: import "../helpers/unit-env.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const home = fs.mkdtempSync(path.join(os.tmpdir(), "tensei-unit-home-"));
process.env.TENSEI_HOME = path.join(home, ".tensei");
process.on("exit", () => fs.rmSync(home, { recursive: true, force: true }));
