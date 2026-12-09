// 창을 띄우지 않고 확인할 수 있는 단위 테스트. 실행: node test/unit.mjs
import assert from "node:assert/strict";
import { terminalCommand } from "../lib/ui-server.mjs";

const ok = (msg) => console.log(`  ✓ ${msg}`);
console.log("\n[unit]");

// ---------- 터미널 열기: 작업 폴더는 코드로 해석되지 않고 데이터로만 넘어가야 한다 ----------

const sid = "0f8e2c1a-1234-4abc-9def-0123456789ab";
const hostileWin = [
  "C:\\work\\proj",
  "C:\\x'; calc; '",
  "C:\\a’;calc;‘", // PowerShell 은 ‘ ’ ‚ ‛ 도 작은따옴표로 읽는다
  "C:\\a‚;Start-Process calc;‛",
  'C:\\a" & calc & "',
  "C:\\a & calc",
  "C:\\a ^& calc %PATH% !x!",
  "C:\\$(calc)\\`whoami`",
  "C:\\a|calc>out",
];
const hostilePosix = ["/home/me/proj", "/tmp/x'; touch pwned; '", '/tmp/a" ; rm -rf ~ ; "', "/tmp/$(touch pwned)", "/tmp/`id`", "/tmp/a’b", "/tmp/a\\'; id; \\'"];

for (const cwd of hostileWin) {
  const c = terminalCommand("win32", cwd, sid);
  assert.equal(c.file, "cmd.exe");
  assert.deepEqual(c.args, ["/d", "/c", "start", "", "cmd.exe", "/k", "claude", "--resume", sid]);
  assert.equal(c.options.cwd, cwd);
}
ok("Windows: 작업 폴더는 spawn 의 cwd 로만 넘기고, 명령 인자는 늘 고정값 + 세션 ID");

for (const cwd of hostilePosix) {
  const linux = terminalCommand("linux", cwd, sid);
  assert.equal(linux.file, "x-terminal-emulator");
  assert.deepEqual(linux.args, ["-e", "bash", "-lc", `claude --resume ${sid}; exec bash`]);
  assert.equal(linux.options.cwd, cwd);

  const mac = terminalCommand("darwin", cwd, sid);
  assert.equal(mac.file, "osascript");
  // 스크립트 줄(-e 다음 값)은 경로와 상관없이 늘 같고, 경로·세션 ID 는 맨 끝 인자로만 들어간다.
  const base = terminalCommand("darwin", "/plain", sid).args.slice(0, -2);
  assert.deepEqual(mac.args.slice(0, -2), base);
  assert.deepEqual(mac.args.slice(-2), [cwd, sid]);
  for (const a of base) assert.ok(!a.includes(cwd));
}
ok("macOS / Linux: 경로는 AppleScript 인자 또는 cwd 로만, 스크립트 본문은 고정");

for (const bad of ["a;calc", "$(calc)", "../x", "x y", "-rf", "", "a'b", "s1\n", "x".repeat(200), null, 42]) {
  for (const p of ["win32", "darwin", "linux"]) assert.throws(() => terminalCommand(p, p === "win32" ? "C:\\x" : "/x", bad), /세션 ID/);
}
ok("세션 ID 는 영문·숫자·-_ 만 (옵션처럼 보이는 '-' 시작도 거부)");

for (const [p, cwd] of [
  ["win32", "relative\\path"],
  ["win32", "C:\\a\nb"],
  ["win32", "\\\\server\\share\\proj"],
  ["darwin", "relative"],
  ["darwin", "/tmp/a\nb"],
  ["linux", "/tmp/a\u0000b"],
  ["linux", ""],
]) {
  assert.throws(() => terminalCommand(p, cwd, sid));
}
ok("상대 경로·제어 문자·네트워크 경로는 거부");

console.log("\n단위 테스트 통과");
