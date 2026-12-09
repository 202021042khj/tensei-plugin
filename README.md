# tensei — 다른 컴퓨터에서 Claude Code 세션 이어받기

`claude --resume` 은 같은 컴퓨터 안에서만 지난 대화를 잇습니다. tensei 는 그걸 **내 다른 컴퓨터에서도** 되게 합니다.

- **턴마다 백업**: Claude 가 답할 때마다(Stop 훅) 대화 기록을 내 저장소에 올립니다. 바뀐 부분만 올리고, 변경이 없으면 네트워크를 쓰지 않습니다. 실제로 올린 턴에는 `✓ tensei: 지금까지의 대화를 저장소에 올렸습니다 (github.com/<계정>/tensei-sessions · 메시지 55개)` 같은 한 줄 알림이 뜨고, 바뀐 것이 없으면 아무것도 표시하지 않습니다.
- **이어받기**: "회사PC 세션 목록 불러와줘" → 번호 고르기 → 원래 대화 기록 **전체**를 이 컴퓨터에 복원하고 경로를 맞춥니다. 요약이 아니라 원본입니다.
- **바통**: 한 세션은 한 번에 한 컴퓨터만 이어갑니다. 바통이 없는 컴퓨터는 올리지 않고 경고만 해서, 대화가 몰래 갈라지거나 최신본을 덮어쓰지 않습니다.

Remote Control(켜져 있는 세션을 원격 조작)과는 다른 기능입니다. 원래 컴퓨터가 꺼져 있어도 됩니다.

## 저장소 — 각자 자기 것을 씁니다

tensei 는 서버를 운영하지 않습니다. 대화 기록은 **사용자 본인의 저장소**에만 갑니다.

| backend | 저장 위치 | 인증 |
|---|---|---|
| `github` | 내 GitHub 비공개 저장소 (기본 `<내 계정>/tensei-sessions`) | `TENSEI_GITHUB_TOKEN` (권장, 아래 참고) → `GITHUB_TOKEN`/`GH_TOKEN` → 로그인된 `gh` 순서 |
| `gitlab` | 내 GitLab 비공개 프로젝트. 회사 설치형은 `--host` | `TENSEI_GITLAB_TOKEN` (권장) → `GITLAB_TOKEN` → 로그인된 `glab` 순서 |
| `folder` | 두 컴퓨터에서 동기화되는 폴더 (Syncthing, NAS, 드라이브) | 없음 |

- **모든 저장소를 기본으로 암호화**합니다 (AES-256-GCM, 대화 조각·세션 목록·바통 모두). 키는 첫 설정 때 자동으로 만들어 `~/.tensei/key` 에 두며, 저장소에는 암호문만 올라갑니다. GitHub·GitLab 은 암호화를 끌 수 없고 공개 저장소는 거부합니다. 동기화 폴더만 `--no-encrypt` 로 끌 수 있으며(경고가 나옵니다), 0.1 에서 암호화 없이 쓰던 폴더는 그대로 쓰입니다. 나중에 `tensei rekey` 로 암호화를 켤 수 있습니다.
- 대화 기록은 256KB 조각으로 나눠 **바뀐 마지막 조각만** 올립니다. 턴마다 대화 전체가 Git 이력에 쌓여 저장소가 불어나는 것을 막기 위해서입니다.
- 옮기는 것은 `~/.claude/projects/**/<세션>.jsonl` 대화 기록뿐입니다. 로그인 정보와 설정은 건드리지 않습니다.

## 대시보드

```bash
tensei ui
```

브라우저에 대시보드가 열립니다. Claude Code 안에서는 "tensei 대시보드 열어줘" 라고 해도 됩니다.

- 처음이면 저장소 고르기 (GitHub / GitLab / 동기화 폴더)
- 컴퓨터별 세션 목록, 바통 위치
- **이어받기** 버튼 → **터미널에서 열기** 로 바로 `claude --resume` 실행
- 다른 PC 연결 코드 보기·복사, 바통만 가져오기, 암호화 키 바꾸기
- 위쪽에 GitHub/GitLab 토큰을 어디서 가져오는지(`TENSEI_GITHUB_TOKEN`, `gh auth token` 등)만 표시합니다. 토큰 값은 보이지 않습니다.

대시보드는 `127.0.0.1` 에만 열리고, 실행할 때마다 새 접속 토큰을 만듭니다. 다른 기기나 다른 웹사이트에서는 접근할 수 없습니다.

## 설치 (터미널)

```bash
# 1. 각 컴퓨터: Claude Code 플러그인과 tensei 명령 설치
claude plugin marketplace add 202021042khj/tensei-plugin
claude plugin install tensei@tensei
npm install -g github:202021042khj/tensei-plugin

# 2. 첫 컴퓨터: 저장소 고르기
tensei init --machine 회사PC --backend github
#   또는 --backend gitlab [--host gitlab.example.com]
#   또는 --backend folder --store "D:/Sync/tensei"        (폴더도 기본으로 암호화)

# 3. 첫 컴퓨터에서 연결 코드 보기
tensei link
#   → 다른 컴퓨터에서 실행할 명령과, tensei-secret:v1: 로 시작하는 연결 코드(비밀 값) 한 줄이 나옵니다

# 4. 다른 컴퓨터에서 (동기화 폴더면 --store "<그 컴퓨터에서 같은 폴더의 경로>" 도 붙임)
tensei join --machine 집PC
#   연결 코드: ← 여기에 3번의 연결 코드를 붙여 넣고 Enter (화면에 보이지 않습니다)
#   "기존 저장소에 연결, 회사PC 의 기록을 읽을 수 있음" 이 나오면 끝
```

**연결 코드는 명령 인자로 넣지 않습니다.** 명령 인자는 셸 기록(PowerShell 의 PSReadLine, `~/.zsh_history` 등)과 프로세스 목록에 남기 때문입니다. `tensei join` 은 연결 코드를 숨김 입력으로 받고, 터미널이 아니면 stdin 의 첫 줄이나 `TENSEI_CONNECT` 환경 변수에서 읽습니다. 메신저·메일·이슈에도 붙여 넣지 마세요. 0.1 의 `tensei init ... --key <키>` 도 계속 되지만, 키가 셸 기록에 남는다는 경고가 나옵니다.

다른 컴퓨터에서는 `init` 을 새로 하지 말고 `join` 을 쓰세요. 키 없이 이미 쓰는 저장소에 `init` 하면, tensei 는 새 키를 만들지 않고 멈춥니다. 새 키로는 기존 기록을 읽을 수 없기 때문입니다. `join` 은 저장소를 만들지 않고 연결만 하며, 키가 맞지 않으면 아무것도 저장하지 않습니다. 대시보드(`tensei ui`)에서 "다른 PC에서 이미 쓰고 있어요"를 골라 연결 코드를 붙여 넣어도 됩니다.

### GitHub/GitLab 토큰을 세션 저장소 전용으로 (권장)

`gh` 로그인 토큰은 계정의 **모든 저장소**에 접근할 수 있고, tensei 는 그 토큰을 매 턴 실행되는 훅 안에서 씁니다. 세션 저장소 하나에만 권한이 있는 토큰을 따로 만들어 `TENSEI_GITHUB_TOKEN` 에 두면, tensei 는 그것을 가장 먼저 씁니다 (`tensei status` 의 `token` 과 대시보드 위쪽에 어디서 가져왔는지 나옵니다).

1. 첫 설정(`tensei init`)으로 저장소를 만든 뒤 — 또는 GitHub 에서 비공개 저장소 `tensei-sessions` 를 직접 만든 뒤 —
2. GitHub → Settings → Developer settings → **Fine-grained personal access tokens** → Generate new token
   - Repository access: **Only select repositories** → `<내 계정>/tensei-sessions`
   - Repository permissions: **Contents: Read and write**, **Metadata: Read-only** (이 둘만)
   - 만료 기간을 정해 두세요.
3. 토큰을 `TENSEI_GITHUB_TOKEN` 환경 변수로 둡니다. 셸 기록에 남지 않게 하세요:
   - Windows: 시작 → "환경 변수 편집" (`rundll32 sysdm.cpl,EditEnvironmentVariables`) 에서 사용자 변수로 추가
   - macOS/Linux: `read -rs t && echo "export TENSEI_GITHUB_TOKEN=$t" >> ~/.zshrc && unset t` (bash 면 `~/.bashrc`)
   - Claude Code 를 다시 시작해야 훅이 새 변수를 봅니다.

GitLab 은 프로젝트 액세스 토큰(Settings → Access tokens, 역할 Developer, 범위 `api`)을 `TENSEI_GITLAB_TOKEN` 에 두면 같은 효과입니다. 전용 토큰은 저장소를 새로 만들 수 없으니, 저장소는 먼저 만들어 두세요.

### 암호화 키 바꾸기

키가 유출됐을 수 있거나, 연결했던 컴퓨터를 더 이상 믿을 수 없으면:

```bash
tensei rekey          # 또는 대시보드의 '키 바꾸기'
```

- 새 키를 만들고, 저장소에 있는 **모든 컴퓨터의 기록**을 새 키로 다시 암호화해 새 위치(`k/<키 ID>/...`)에 씁니다. 다 쓴 뒤에 저장소 맨 위의 키 표식(`tensei-key.json`) 한 파일만 바꿔 전환하고, 예전 위치의 파일은 지웁니다.
- 도중에 실패하면 표식은 그대로라 **예전 키와 예전 파일로 계속 쓸 수 있습니다**. 표식을 바꾼 직후 끊겨도 다음 실행 때 `~/.tensei/key.pending` 의 새 키로 마저 바꿉니다. 예전 키는 `~/.tensei/key.prev` 에 남습니다.
- 끝나면 새 연결 코드가 나옵니다. 다른 컴퓨터는 예전 키로 아무것도 올리지 않고 "저장소의 암호화 키가 바뀌었습니다 … `tensei join` 으로 다시 연결하세요" 경고만 띄우니, 각 컴퓨터에서 `tensei join --machine <원래 이름>` 으로 다시 연결하세요.
- 키를 바꾸는 동안에는 다른 컴퓨터에서 Claude Code 를 쓰지 마세요. 그 사이 올라간 내용은 새 위치에 빠질 수 있습니다 (다시 연결한 뒤 그 세션의 다음 턴에 전체를 다시 올립니다).
- **Git 이력은 지워지지 않습니다.** GitHub/GitLab 의 예전 커밋에는 예전 키로 암호화된 기록이 남으니, 키가 유출됐다면 저장소를 지우고 새로 만드는 것이 가장 안전합니다.
- 모든 컴퓨터를 0.2 이상으로 올린 뒤에 실행하세요. 0.1 은 키 표식을 모릅니다 (0.1 이 예전 위치에 쓰는 내용은 새 키 쪽에 섞이지 않고 무시됩니다).
- 암호화 없이 쓰던 동기화 폴더에서 실행하면 암호화를 켜는 것이 됩니다.

예전에 `tensei@tensei-local` 로 설치했다면 `claude plugin marketplace remove tensei-local` 로 지우고 위 1번을 다시 실행하세요. 업데이트는 `claude plugin marketplace update tensei` 과 `npm install -g github:202021042khj/tensei-plugin` 을 다시 실행하면 됩니다. 개발 중에는 이 폴더에서 `claude --plugin-dir .` 로 바로 띄워 보고, `node bin/tensei.mjs` 로 CLI 를 쓸 수 있습니다.

## 쓰기

Claude Code 안에서:

- "회사PC 세션 목록 불러와줘"
- "3번 이어받을래" → 안내되는 `claude --resume <ID>` 를 새 터미널에서 실행

터미널에서:

```bash
tensei status
tensei machines
tensei list 회사PC
tensei pull 회사PC <세션ID> [--cwd <이 컴퓨터의 프로젝트 경로>]
tensei take <세션ID>     # 대화는 그대로 두고 바통만 가져오기
tensei link              # 다른 컴퓨터를 연결할 연결 코드 보기
tensei join --machine <이름> [--store <폴더>]   # 연결 코드로 연결 (코드는 숨김 입력)
tensei rekey             # 암호화 키 바꾸기
```

## 알아 둘 것

- **코드 상태는 따라오지 않습니다.** 대화 기록만 옮깁니다. 다른 컴퓨터에서 바꾼 코드는 git 등으로 먼저 맞추세요.
- **비공식 형식에 기대고 있습니다.** Claude Code 문서는 대화 기록(JSONL) 형식이 버전마다 바뀔 수 있다고 합니다. 다른 컴퓨터로 옮긴 기록을 `--resume` 으로 여는 것도 공식 지원 방식은 아닙니다.
- **업무 코드가 담긴 대화**를 개인 저장소로 옮기는 것은 회사 보안 정책에 걸릴 수 있습니다.
- **키를 잃으면 백업을 읽을 수 없습니다.** `~/.tensei/key` 를 안전한 곳에 따로 보관하세요.
- **암호화해도 남는 정보.** 대화 내용·제목·작업 경로·바통(누가 이어가는지)은 암호화되지만, 다음은 저장소를 볼 수 있는 사람에게 보입니다: 파일 경로의 **컴퓨터 이름**(`machines/<이름>/`)과 **세션 ID**(임의의 UUID), 세션마다의 **조각 수와 파일 크기**(대화 길이를 짐작할 수 있음), 그리고 Git 커밋의 **시각**(언제 Claude 를 썼는지). 커밋 메시지는 모두 `tensei: sync` 라서 이름·ID·메시지 수를 담지 않습니다. 경로까지 가리는 것은 하지 않았습니다 — 크기와 시각은 Git 이력에서 어차피 보이므로 가리는 효과가 작고, 기존 저장소와의 호환이 복잡해지기 때문입니다. 컴퓨터 이름이 신경 쓰이면 `--machine` 에 실명·회사명이 드러나지 않는 이름을 쓰세요.
- **설치 경로는 GitHub main 입니다.** `claude plugin marketplace update` 와 `npm install -g github:202021042khj/tensei-plugin` 은 그때의 main 을 그대로 받아, 매 턴 훅으로 실행합니다. 이 코드는 대화 기록·암호화 키·저장소 토큰에 접근하므로, main 에 악성 변경이 들어가면(계정 탈취 등) 다음 업데이트 때 그대로 실행됩니다. 업데이트 전에 CHANGELOG 와 커밋을 확인하고, CLI 는 확인한 커밋으로 고정해 설치할 수 있습니다: `npm install -g github:202021042khj/tensei-plugin#<커밋>`. 전용 토큰(위)을 쓰면 피해 범위가 세션 저장소 하나로 줄어듭니다.
- 경로 변환은 대화 기록 안의 원래 작업 경로 문자열을 새 경로로 바꾸는 방식입니다.

## 버전 올리기

플러그인은 main 브랜치에 푸시하면 바로 배포됩니다. 별도 릴리스는 필요 없습니다.

1. `.claude-plugin/plugin.json` 과 `package.json` 의 `version` 을 함께 올립니다. Claude Code 는 이 값이 바뀌어야 설치된 플러그인을 새로 받습니다.
2. `CHANGELOG.md` 맨 위에 `## <버전> - YYYY-MM-DD` 칸을 만들고 바뀐 점을 `- ` 목록으로 적습니다 (영어).
3. main 에 푸시합니다. tensei 사이트의 Download 페이지가 한 시간 안에 새 버전과 패치 노트를 보여 줍니다.

## 구조

```
.claude-plugin/plugin.json       플러그인 정보 (version 은 여기서만 관리)
CHANGELOG.md                     버전별 변경 내용 (사이트 패치 노트)
.claude-plugin/marketplace.json  로컬 설치용 마켓플레이스
.mcp.json                        MCP 서버 등록
hooks/hooks.json                 Stop(턴마다 백업), SessionStart(바통 확인)
skills/tensei/SKILL.md           자연어 요청 → 도구 호출
bin/tensei.mjs                   CLI + 훅 진입점
bin/mcp-server.mjs               MCP 서버 (의존성 없음)
lib/ui-server.mjs, ui/index.html 로컬 대시보드
lib/core.mjs                     백업·목록·복원·바통·암호화·조각
lib/stores.mjs                   저장소 어댑터: folder / github / gitlab
test/e2e.mjs, mock-forge.mjs     세 저장소에서 두 컴퓨터 흉내 테스트 (npm test)
test/unit.mjs                    터미널 열기 명령 등 단위 테스트 (창을 띄우지 않음)
```
