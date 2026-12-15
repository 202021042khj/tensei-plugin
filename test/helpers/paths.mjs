// 테스트가 함께 쓰는 경로·문자열 상수.
import path from "node:path";
import { fileURLToPath } from "node:url";

// 저장소 맨 위 폴더 (test/helpers 의 두 단계 위)
export const root = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
export const line = (o) => JSON.stringify(o) + "\n";
// 두 PC의 작업 경로. 테스트는 두 PC 모두 이 PC에서 흉내 내고, 양쪽 모두 이어받는 대상(--cwd)이 되므로
// 테스트를 돌리는 PC의 절대 경로여야 한다 (restore 가 이 PC 기준으로 path.resolve 한다).
export const win = process.platform === "win32";
export const cwdA = win ? "C:\\work\\proj" : "/work/proj";
export const cwdB = win ? "D:\\home\\proj" : "/home/proj";
export const reEscape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, (c) => "\\" + c);
// 대화 기록(JSON) 안에 적히는 모양: 역슬래시는 두 개로, 슬래시 쪽 모양은 그대로
export const jsonPath = (p) => JSON.stringify(p).slice(1, -1);
export const fwdPath = (p) => p.replace(/\\/g, "/");
// ~/.claude/projects 아래 폴더 이름 (encodeProjectDir 와 같은 규칙)
export const dirA = cwdA.replace(/[^a-zA-Z0-9]/g, "-");
export const dirB = cwdB.replace(/[^a-zA-Z0-9]/g, "-");
