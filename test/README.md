# 테스트

Node 내장 `node:test` 만 쓴다 (새 의존성 없음, Node 18 이상). 파일 하나가 한 영역이고, 파일마다 따로 프로세스로 돈다.
그래서 한 시나리오가 실패해도 다른 파일은 그대로 돌고, 파일 하나만 따로 돌릴 수 있다.

## 파일 이름

- `test/unit/<영역>.test.mjs` — 창·자식 프로세스 없이 lib/ 를 바로 불러 확인하는 단위 테스트
- `test/e2e/<영역>.test.mjs` — bin/tensei.mjs 를 자식 프로세스로 부르고, PC마다 임시 HOME 을 쓰는 시나리오
- `test/helpers/*.mjs` — 테스트가 아닌 도우미 (`.test.mjs` 로 끝나지 않으므로 실행기가 돌리지 않는다)
- `test/mock-forge.mjs` — 가짜 GitHub / GitLab API

영역 이름은 짧은 영어 소문자·하이픈으로 (`rename.test.mjs`, `big-sessions.test.mjs`). 실행기의 거르기가 경로의 일부로 찾는다.

## 파일 구조

- 단위 파일은 **맨 첫 줄**에 `import "../helpers/unit-env.mjs";` 를 둔다. lib/ 를 불러오기 전에 TENSEI_HOME 을 임시 폴더로 돌려,
  진짜 `~/.tensei` 를 읽거나 쓰지 않게 한다. 이 줄보다 위에 다른 import 를 두지 않는다.
- e2e 파일은 도우미를 `../helpers/e2e.mjs` 에서 한꺼번에 불러오고, 맨 위에서 가짜 API 를 띄운다:

  ```js
  import { describe, test } from "node:test";
  import assert from "node:assert/strict";
  import { useForge, makeEnv, ok, cleanup } from "../helpers/e2e.mjs";

  const forge = await useForge(); // 프로세스마다 하나. 파일의 테스트가 모두 끝나면 닫힌다.

  describe("PC 이름 바꾸기", () => {
    for (const b of ["github", "gitlab"]) {
      test(`[${b}] 실패 경로, 다른 PC·이 PC`, async () => {
        forge.repos.clear();
        // ... 이 테스트가 쓸 상태를 모두 여기서 만든다
      });
    }
  });
  ```

- 저장소 종류마다 테스트 하나: `for (const b of ["folder", "github", "gitlab"]) test(\`[${b}] ...\`, ...)`.
  예전 `async function 시나리오(backend)` 하나가 `test` 하나가 된다. 길면 상태를 이어 쓰지 않는 단위로 `t.test` 나 테스트 여럿으로 나눠도 된다.
- **파일마다 쓸 상태를 모두 스스로 만든다.** 다른 파일·다른 시나리오가 남긴 저장소·임시 폴더·forge.limits 에 기대지 않는다.
  같은 파일 안에서도 테스트를 시작할 때 `forge.repos.clear()` 등으로 처음 상태를 만들고, 바꾼 `forge.limits` 는 되돌리고,
  임시 폴더는 `finally { cleanup(T) }` 로 지운다.
- `later()` 의 시계는 파일(프로세스)마다 0 에서 시작해 앞으로만 간다.

## ok() 와 node:test

- 실패를 알리는 것은 `assert` 다. 모든 `assert` 와 그 메시지는 예전 그대로 둔다.
- `ok("...")` 는 `test/helpers/ok.mjs` 의 작은 기록기로 남긴다: 예전처럼 `  ✓ <문장>` 한 줄을 찍어 어디까지 통과했는지 보여 줄 뿐,
  테스트를 만들지 않는다. 예전 `ok("...")` 줄은 문장을 바꾸지 않고 그대로 옮긴다.
- node:test 의 테스트 이름은 `[backend] <예전 시나리오 함수 위 주석의 요지>` 처럼 짓는다.

## 도우미 (test/helpers)

| 파일 | 내보내는 것 |
| --- | --- |
| `paths.mjs` | `root`, `line`, `win`, `cwdA`, `cwdB`, `dirA`, `dirB`, `reEscape`, `jsonPath`, `fwdPath` |
| `ok.mjs` | `ok` |
| `forge.mjs` | `useForge` (프로세스마다 가짜 API 하나, 끝나면 닫음), `getForge`, `holdUploads`, `held` |
| `cli.mjs` | `shAll`, `sh`, `mcpCall`, `makeEnv`, `later`, `cleanup`, `waitFor`, `workersIdle`, `uploadNotice`, `decodeCode`, `codeLine` |
| `store.mjs` | `storeAccess`, `assertStub`, `twoPcs`, `transcript`, `say`, `sealLegacy`, `openSealed` |
| `e2e.mjs` | 위 다섯 파일을 모두 다시 내보낸다 (e2e 파일은 여기서 불러온다) |
| `unit-env.mjs` | 내보내는 것 없음. 단위 파일의 맨 첫 import |

`makeEnv`·`holdUploads`·`held`·`storeAccess`·`twoPcs` 는 가짜 API 를 쓰므로 `await useForge()` 뒤에만 부른다.
`waitFor(fn, what, ms = 30000)` 는 `fn()` 이 참이 될 때까지 50ms 마다 보고, 시간이 지나면 `<what> 기다리다 시간 초과` 로 실패한다.

## 실행

```sh
npm test                      # 단위 + e2e 모두
npm run test:unit             # 단위만
npm run test:e2e              # e2e 만
npm test -- rename            # 경로에 'rename' 이 든 파일만 (여러 개를 주면 그중 하나라도 든 파일)
npm run test:e2e -- deletion  # e2e 중 'deletion'
node --test test/e2e/rename.test.mjs   # 파일 하나를 바로
```

`scripts/run-tests.mjs` 가 파일을 찾아 파일마다 `node --test <파일>` 로 돌린다 (Node 18·20 은 글롭·--test-concurrency 를 받지 못한다).
단위 파일은 한꺼번에, e2e 파일은 `TENSEI_TEST_JOBS` 개씩 (기본 min(4, CPU 수 - 1)) 함께 돈다. 여럿을 함께 돌리면 출력은 파일이 끝날 때 파일별로 묶여 나오고,
하나만 돌거나 `TENSEI_TEST_JOBS=1` 이면 바로 흘러나온다. 마지막에 통과·실패한 파일을 정리하고, 하나라도 실패하면 0 이 아닌 코드로 끝난다.

어떤 테스트도 진짜 `~/.tensei` 나 진짜 GitHub/GitLab 을 쓰지 않는다 (임시 HOME, 가짜 API).
