// 테스트 실행기: test/unit/**/*.test.mjs 와 test/e2e/**/*.test.mjs 를 파일마다 따로 `node --test <파일>` 로 돌린다.
// Node 18·20 의 --test 는 글롭·--test-concurrency 를 받지 못하므로 파일 찾기와 동시 실행은 여기서 한다.
//
//   node scripts/run-tests.mjs                 단위 + e2e 모두
//   node scripts/run-tests.mjs --unit          단위만
//   node scripts/run-tests.mjs --e2e           e2e 만
//   node scripts/run-tests.mjs rename deletion 경로에 'rename' 또는 'deletion' 이 든 파일만 (npm test -- rename)
//
// 동시에 도는 e2e 파일 수: TENSEI_TEST_JOBS (기본 min(4, CPU 수 - 1), 적어도 1). 단위 파일은 가벼워 한꺼번에 돌린다.
// 파일 하나만 돌거나 TENSEI_TEST_JOBS=1 이면 출력을 바로 흘려 보내고, 여럿을 함께 돌리면 파일이 끝날 때 파일별로 묶어 보여 준다.
// 하나라도 실패하면 0 이 아닌 코드로 끝나고, 마지막에 통과·실패한 파일을 정리한다.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--")));
const filters = args.filter((a) => !a.startsWith("--")).map((a) => a.replaceAll("\\", "/"));
for (const f of flags) {
  if (f !== "--unit" && f !== "--e2e") {
    console.error(`알 수 없는 옵션: ${f} (쓸 수 있는 것: --unit, --e2e)`);
    process.exit(2);
  }
}
const kinds = flags.size ? [...flags].map((f) => f.slice(2)) : ["unit", "e2e"];

// 폴더 아래의 *.test.mjs (fs.readdirSync 의 recursive 는 Node 18.17 부터라 직접 내려간다)
function findTests(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .flatMap((e) => (e.isDirectory() ? findTests(path.join(dir, e.name)) : e.isFile() && e.name.endsWith(".test.mjs") ? [path.join(dir, e.name)] : []))
    .sort();
}
const rel = (f) => path.relative(root, f).replaceAll("\\", "/");
const pick = (files) => (filters.length ? files.filter((f) => filters.some((s) => rel(f).includes(s))) : files);
const groups = kinds.map((k) => ({ kind: k, files: pick(findTests(path.join(root, "test", k))) }));
const total = groups.reduce((n, g) => n + g.files.length, 0);
if (!total) {
  console.error(`돌릴 테스트 파일이 없습니다 (${kinds.join(", ")}${filters.length ? `, 거르기: ${filters.join(" ")}` : ""})`);
  process.exit(1);
}

const envJobs = Number.parseInt(process.env.TENSEI_TEST_JOBS ?? "", 10);
const jobs = envJobs > 0 ? envJobs : Math.max(1, Math.min(4, os.cpus().length - 1));
// spec 형식으로 보여 준다 (--test-reporter 는 Node 18.15 부터. 없으면 기본 TAP)
const reporter = process.allowedNodeEnvironmentFlags.has("--test-reporter") ? ["--test-reporter=spec"] : [];
const stream = total === 1 || jobs === 1;

// 파일 하나를 자식 프로세스로 돌린다. 반환: { file, code, ms }
function runFile(file) {
  const name = rel(file);
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--test", ...reporter, file], { cwd: root, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    const chunks = [];
    if (stream) console.log(`\n=== ${name}`);
    else console.log(`▶ ${name}`);
    const take = (target) => (c) => (stream ? target.write(c) : chunks.push(c));
    child.stdout.on("data", take(process.stdout));
    child.stderr.on("data", take(process.stderr));
    child.on("error", (err) => chunks.push(Buffer.from(`\n${err.stack}\n`)));
    child.on("close", (code, signal) => {
      const ms = Date.now() - started;
      const failed = code !== 0;
      if (!stream) {
        console.log(`\n=== ${name} (${failed ? "실패" : "통과"}, ${(ms / 1000).toFixed(1)}s)`);
        process.stdout.write(Buffer.concat(chunks));
      }
      resolve({ file: name, code: code ?? (signal ? `signal ${signal}` : 1), ms, failed });
    });
  });
}

// files 를 한 번에 limit 개까지 돌린다.
async function pool(files, limit) {
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < files.length) results.push(await runFile(files[next++]));
  };
  await Promise.all(Array.from({ length: Math.min(limit, files.length) }, worker));
  return results;
}

const started = Date.now();
const results = [];
for (const g of groups) {
  if (!g.files.length) continue;
  const limit = g.kind === "unit" ? g.files.length : jobs;
  console.log(`\n[${g.kind}] 파일 ${g.files.length}개${g.files.length > 1 ? `, 동시에 ${Math.min(limit, g.files.length)}개` : ""}`);
  results.push(...(await pool(g.files, limit)));
}

const failed = results.filter((r) => r.failed);
console.log(`\n---- 테스트 파일 ${results.length}개 중 통과 ${results.length - failed.length}, 실패 ${failed.length} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
for (const r of results) console.log(`  ${r.failed ? "✗" : "✓"} ${r.file} (${(r.ms / 1000).toFixed(1)}s)${r.failed ? ` — 종료 코드 ${r.code}` : ""}`);
process.exitCode = failed.length ? 1 : 0;
