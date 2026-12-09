# tensei — 다른 컴퓨터에서 Claude Code 세션 이어받기

`claude --resume` 은 같은 컴퓨터 안에서만 지난 대화를 잇습니다. tensei 는 그걸 **내 다른 컴퓨터에서도** 되게 합니다.

- **턴마다 백업**: Claude 가 답할 때마다(Stop 훅) 대화 기록을 내 저장소에 올립니다. 바뀐 부분만 올리고, 변경이 없으면 네트워크를 쓰지 않습니다.
- **이어받기**: "회사PC 세션 목록 불러와줘" → 번호 고르기 → 원래 대화 기록 **전체**를 이 컴퓨터에 복원하고 경로를 맞춥니다. 요약이 아니라 원본입니다.
- **바통**: 한 세션은 한 번에 한 컴퓨터만 이어갑니다. 바통이 없는 컴퓨터는 올리지 않고 경고만 해서, 대화가 몰래 갈라지거나 최신본을 덮어쓰지 않습니다.

Remote Control(켜져 있는 세션을 원격 조작)과는 다른 기능입니다. 원래 컴퓨터가 꺼져 있어도 됩니다.

## 저장소 — 각자 자기 것을 씁니다

tensei 는 서버를 운영하지 않습니다. 대화 기록은 **사용자 본인의 저장소**에만 갑니다.

| backend | 저장 위치 | 인증 |
|---|---|---|
| `github` | 내 GitHub 비공개 저장소 (기본 `<내 계정>/tensei-sessions`) | 로그인된 `gh`, 또는 `GITHUB_TOKEN` (repo 권한) |
| `gitlab` | 내 GitLab 비공개 프로젝트. 회사 설치형은 `--host` | `GITLAB_TOKEN` (api 권한), 또는 로그인된 `glab` |
| `folder` | 두 컴퓨터에서 동기화되는 폴더 (Syncthing, NAS, 드라이브) | 없음 |

- GitHub·GitLab 은 **항상 암호화**합니다 (AES-256-GCM). 키는 첫 설정 때 자동으로 만들어 `~/.tensei/key` 에 두며, 저장소에는 암호문만 올라갑니다. 공개 저장소는 거부합니다.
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
- 다른 PC 연결 명령 보기·복사, 바통만 가져오기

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
#   또는 --backend folder --store "D:/Sync/tensei" --encrypt

# 3. 첫 컴퓨터에서 다른 컴퓨터를 연결할 명령 보기 (암호화 키가 들어 있으니 직접 옮겨 입력하세요)
tensei link
#   → tensei init --machine <다른-PC-이름> --backend github --repo <계정>/tensei-sessions --key <키>

# 4. 다른 컴퓨터에서 그 명령 실행 (<다른-PC-이름> 만 바꿈)
#   "기존 저장소에 연결, 회사PC 의 기록을 읽을 수 있음" 이 나오면 끝
```

다른 컴퓨터에서는 `init` 을 새로 하지 말고 3번 명령을 쓰세요. 키 없이 이미 쓰는 저장소에 `init` 하면, tensei 는 새 키를 만들지 않고 멈춥니다. 새 키로는 기존 기록을 읽을 수 없기 때문입니다. `--key` 가 있으면 저장소를 만들지 않고 연결만 하며, 키가 맞지 않으면 아무것도 저장하지 않습니다. 대시보드(`tensei ui`)에서 "다른 PC에서 이미 쓰고 있어요"를 골라 명령을 붙여 넣어도 됩니다.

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
```

## 알아 둘 것

- **코드 상태는 따라오지 않습니다.** 대화 기록만 옮깁니다. 다른 컴퓨터에서 바꾼 코드는 git 등으로 먼저 맞추세요.
- **비공식 형식에 기대고 있습니다.** Claude Code 문서는 대화 기록(JSONL) 형식이 버전마다 바뀔 수 있다고 합니다. 다른 컴퓨터로 옮긴 기록을 `--resume` 으로 여는 것도 공식 지원 방식은 아닙니다.
- **업무 코드가 담긴 대화**를 개인 저장소로 옮기는 것은 회사 보안 정책에 걸릴 수 있습니다.
- **키를 잃으면 백업을 읽을 수 없습니다.** `~/.tensei/key` 를 안전한 곳에 따로 보관하세요.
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
```
