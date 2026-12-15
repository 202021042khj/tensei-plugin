<p align="center">
  <img src="docs/assets/banner.jpg" alt="tensei — 다른 기기에서 Claude Code 세션 이어받기" width="100%">
</p>

<p align="center">
  <a href="https://github.com/202021042khj/tensei-plugin/releases"><img src="https://img.shields.io/github/v/release/202021042khj/tensei-plugin?label=release&color=e5322d" alt="최신 릴리스"></a>
  <a href="https://github.com/202021042khj/tensei-plugin/actions/workflows/ci.yml"><img src="https://github.com/202021042khj/tensei-plugin/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT 라이선스"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A518-339933.svg?logo=node.js&logoColor=white" alt="Node 18 이상"></a>
  <a href=".claude-plugin/plugin.json"><img src="https://img.shields.io/badge/Claude%20Code-plugin-d97757.svg" alt="Claude Code 플러그인"></a>
  <img src="https://img.shields.io/badge/dependencies-0-success.svg" alt="의존성 없음">
</p>

<p align="center">
  <a href="README.md">English</a> · <b>한국어</b>
  <br>
  <a href="#-빠른-시작">빠른 시작</a> ·
  <a href="#-기능">기능</a> ·
  <a href="#-동작-방식">동작 방식</a> ·
  <a href="#-대시보드">대시보드</a> ·
  <a href="#-보안과-개인정보">보안</a> ·
  <a href="#-자주-묻는-질문">FAQ</a>
</p>

---

`claude --resume` 은 대화를 시작한 컴퓨터에서만 이어집니다. 회사 PC에서 하던 작업이 집에서는 보이지 않습니다.

**tensei**(転生, 환생)는 Claude Code 세션의 **대화 기록 원문 전체**(요약이 아닙니다)를 **내가 가진** 저장소에 백업하고, 다른 기기에서 경로를 맞춰 되살립니다. 처음 기기는 꺼져 있어도 됩니다. tensei 서버는 없습니다. 대화는 암호화된 채로 내 저장소나 폴더로만 갑니다.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🔐 암호화</h3>
      brotli 로 압축한 뒤 AES-256-GCM 으로 암호화합니다. 저장소에는 암호문만 올라가고, 키는 연결 코드 안에 담길 때 말고는 내 기기를 떠나지 않습니다.
    </td>
    <td width="33%" valign="top">
      <h3>🗂 내 저장소</h3>
      비공개 GitHub 저장소, GitLab 프로젝트(자체 서버 포함), 또는 동기화 폴더. 가입할 서비스가 없습니다.
    </td>
    <td width="33%" valign="top">
      <h3>🏃 바통 하나</h3>
      한 세션은 한 번에 한 기기만 이어 갑니다. 대화가 몰래 갈라지거나 서로 덮어쓰지 않습니다.
    </td>
  </tr>
</table>

## 🚀 빠른 시작

**1. 모든 기기에서** 플러그인과 CLI 를 설치합니다.

```bash
claude plugin marketplace add 202021042khj/tensei-plugin
claude plugin install tensei@tensei
npm install -g github:202021042khj/tensei-plugin
```

**2. 첫 기기에서** 저장소를 고르고 연결 코드를 봅니다.

```bash
tensei init --machine 회사PC --backend github     # 또는 --backend gitlab [--host gitlab.example.com]
                                                  # 또는 --backend folder --store "D:/Sync/tensei"
tensei link                                       # 다른 기기에서 실행할 명령과 비밀 연결 코드가 나옵니다
```

**3. 나머지 기기에서** 연결합니다. 연결 코드는 화면에 보이지 않는 입력으로 받습니다.

```bash
tensei join --machine 집PC                         # 동기화 폴더면 --store "<이 기기에서 같은 폴더의 경로>"
```

끝입니다. Claude Code 에서 **`/tensei`** 를 입력하면 대시보드가 열리고, *"회사PC 세션 목록 불러와줘"* 처럼 말해도 됩니다.

> [!IMPORTANT]
> 연결 코드에는 암호화 키가 들어 있습니다. 명령 인자로 넣거나 메신저·메일·이슈에 붙여 넣지 마세요. 터미널이 아니면 `tensei join` 은 stdin 이나 `TENSEI_CONNECT` 에서 읽습니다.

> [!TIP]
> `gh`·`glab` 이 없어도 됩니다. `tensei init`·`tensei join` 이 터미널에서 토큰을 바로 물어보고(숨김 입력) 확인한 뒤 이어 갑니다.

## ✨ 기능

| | |
|---|---|
| **자동 백업** | Stop 훅이 바뀐 세션을 적어 두고, 간격(기본 60분)이 지나면 이 기기의 바뀐 세션을 모두 **커밋 하나로** 올립니다. SessionEnd 훅이 마지막 몇 턴까지 챙깁니다. |
| **지금 올리기** | `/tensei:upload [제목]`, `tensei upload [세션]`, 대시보드의 *지금 올리기*. |
| **어디서든 이어받기** | `/tensei:list [기기]` 나 말로 요청하고 번호를 고르면, 작업 경로를 이 기기에 맞게 바꿔 대화 전체를 되살립니다. |
| **바통** | 바통이 없는 기기는 올리지 않고 경고합니다. `tensei take` 로 다시 가져옵니다. |
| **작은 이력** | 대화 기록을 256KB 조각으로 나누고 바뀐 조각만 올립니다. |
| **로컬 대시보드** | OS 아이콘이 붙은 기기 목록, 세션, 대화 미리보기, 이어받기, 제목, 설정, 키 바꾸기, 지우기. |
| **키 바꾸기** | `tensei rekey` 가 모든 기기의 백업을 다시 암호화하고 마지막에 한 번에 전환합니다. |
| **MCP 도구** | Claude 가 목록 보기, 이어받기, 바통 가져오기, 올리기, 기기 목록, 대시보드 열기를 할 수 있습니다. |
| **내 언어로** | 메시지는 Claude Code 에서 쓰는 언어(영어·한국어)를 따릅니다 (`tensei config --lang ko\|en\|auto`). |
| **의존성 없음** | Node.js 18 이상만 있으면 됩니다. |

## 🧭 동작 방식

```mermaid
flowchart LR
  A["Claude Code<br/>회사PC"] -->|Stop / SessionEnd 훅| B["바뀐 세션<br/>256KB 조각"]
  B -->|brotli + AES-256-GCM<br/>간격마다 커밋 하나| C[("내 저장소<br/>또는 동기화 폴더")]
  C -->|/tensei:list · 이어받기| D["집PC<br/>~/.claude/projects"]
  D -->|바통 가져오기| E["claude --resume"]
```

1. 턴이 끝날 때마다 Stop 훅이 세션을 '바뀜'으로 적습니다. 간격이 차면 바뀐 조각을 압축·암호화해 한꺼번에 커밋합니다. 커밋 메시지는 늘 `tensei: sync` 입니다.
2. 다른 기기에서 세션을 골라 이어받으면, 대화 기록을 `~/.claude/projects/<폴더>/<세션>.jsonl` 에 쓰고 작업 경로를 이 기기에 맞게 바꿉니다 (경로를 제안하고, 확인을 받습니다).
3. 이어받으면 바통이 넘어와, 처음 기기는 바통을 되찾기 전까지 그 세션을 올리지 않습니다.

## 🗄 저장소 고르기

| 백엔드 | 위치 | 인증 |
|---|---|---|
| `github` | 비공개 GitHub 저장소 (기본 `<계정>/tensei-sessions`) | `TENSEI_GITHUB_TOKEN`(권장) → `GITHUB_TOKEN` / `GH_TOKEN` → 로그인한 `gh` |
| `gitlab` | 비공개 GitLab 프로젝트 (그룹 프로젝트 포함, `--host` 로 자체 서버) | `TENSEI_GITLAB_TOKEN`(권장) → `GITLAB_TOKEN` → 로그인한 `glab` |
| `folder` | 기기끼리 동기화되는 폴더 (Syncthing, NAS, 클라우드 드라이브) | 없음 |

대시보드나 설정 중 입력한 토큰(`~/.tensei/tokens.json`, 나만 읽을 수 있음)을 가장 먼저 씁니다. GitHub·GitLab 저장소는 늘 암호화하고, 공개 저장소는 거부합니다. 동기화 폴더도 기본으로 암호화합니다 (`--no-encrypt` 로 끌 수 있지만 경고가 나옵니다).

## 🖥 대시보드

```bash
tensei ui      # 또는 Claude Code 에서 /tensei
```

`127.0.0.1:4377` 에서 실행할 때마다 새 접근 토큰으로 보호되는 로컬 웹 앱입니다. 기본은 영어이고 한국어를 고를 수 있습니다.

- **기기**: 모든 기기를 OS 아이콘과 함께 보여 줍니다. 이 기기는 *This Mac* 또는 *This PC* 로 나옵니다. 기기마다 이름 바꾸기(커밋 하나, 다른 기기는 다음 실행 때 새 이름을 따름), 자동 백업 간격(다른 기기 것도), 지우기.
- **세션**: 마지막 대화 미리보기(읽기 전용), 정보, 활동 기록, 제목, 작업 경로. *이어받기* 는 작업 경로를 확인받습니다. 이 기기에 맞게 바꾼 경로를 제안하거나(`/Users/a/x` → `C:\Users\b\x`) *원래 경로 사용* 을 고를 수 있고, 취소하면 아무것도 하지 않습니다.
- **기기 추가**: 연결 명령과 연결 코드를 따로 보여 줍니다.
- **설정**: 계정, 토큰(어디서 왔는지와 끝 4자리만), 저장소, 암호화 키, 언어.

tensei 웹사이트의 *Dashboard* 버튼은 `127.0.0.1:4377` 에서 실행 중인 대시보드를 찾아 새 탭으로 열고, 없으면 실행 방법을 보여 줍니다.

<table>
  <tr>
    <td><img src="docs/assets/site-download.jpg" alt="tensei 웹사이트: 다운로드 페이지"></td>
    <td><img src="docs/assets/site-docs.jpg" alt="tensei 웹사이트: 대시보드 문서"></td>
  </tr>
  <tr>
    <td align="center"><sub>다운로드 페이지</sub></td>
    <td align="center"><sub>문서</sub></td>
  </tr>
</table>

## 🛡 보안과 개인정보

- **암호화**: 키는 첫 설정 때 `~/.tensei/key` 에 만들어지고, 연결 코드 안에서만 옮겨집니다. 키를 잃으면 백업을 읽을 수 없으니 따로 보관하세요.
- **저장소에서 보이는 것**: 폴더 구조(`machines/<기기>/sessions/<세션 ID>/…`), 파일 크기, 커밋 시각. 대화 내용·제목·세션 목록·바통·설정·기기의 OS 와 홈 폴더는 암호화됩니다. 기기 이름에는 실명이나 회사명을 쓰지 마세요.
- **대화 기록만 옮깁니다**: tensei 는 `~/.claude/projects/<폴더>/<세션>.jsonl` 만 읽고 씁니다. Claude 로그인 정보와 설정은 건드리지 않으니, 각 기기에서 Claude Code 에 직접 로그인하세요.
- **전용 토큰**: 세션 저장소 하나로 제한한 GitHub fine-grained 토큰(*Contents: Read and write*, *Metadata: Read-only*)이나 GitLab 프로젝트 액세스 토큰(*Maintainer*, `api`)을 쓰세요. 토큰은 화면에 찍지 않습니다.
- **Git 이력은 남습니다**: 키가 새었을 수 있으면 `tensei rekey` 를 실행하고 저장소를 새로 만드는 것도 고려하세요.
- **업데이트는 코드를 실행합니다**: 플러그인 업데이트는 그때의 `main` 을 받습니다. [릴리스 노트](https://github.com/202021042khj/tensei-plugin/releases)를 먼저 보거나, CLI 를 커밋으로 고정해 설치하세요: `npm install -g github:202021042khj/tensei-plugin#<커밋>`.

## 🏢 회사에서 쓸 때

tensei 는 **내 계정으로, 내 기기끼리** 쓰는 도구입니다. 계정을 함께 쓰거나 사용량 한도를 피하는 용도가 아닙니다.

Claude Team·Enterprise 의 대화는 조직의 데이터입니다. 어디로든 옮기기 전에 회사 정책을 확인하세요. 회사 GitLab(`--backend gitlab --host <회사 호스트>`)을 쓰면 회사 저장소에만 남습니다. 자체 GitLab 에는 `TENSEI_GITLAB_TOKEN`(또는 `GITLAB_HOST` 가 그 서버일 때의 `GITLAB_TOKEN`)만 보내고, `glab` 로그인은 보내지 않습니다.

## ❓ 자주 묻는 질문

<details>
<summary><b>Remote Control 과 같은 건가요?</b></summary>

아닙니다. Remote Control 은 실행 중인 세션을 원격으로 조작합니다. tensei 는 대화 기록을 옮겨, 처음 기기가 꺼져 있어도 다른 곳에서 이어 가게 합니다.
</details>

<details>
<summary><b>코드도 같이 옮겨지나요?</b></summary>

아니요, 대화만 옮깁니다. 코드는 git 등으로 먼저 맞추세요.
</details>

<details>
<summary><b>다른 기기의 백업은 얼마나 최신인가요?</b></summary>

길면 간격 하나만큼 늦습니다. 이어받을 때 *"마지막 백업: 12분 전 (회사PC)"* 처럼 알려 줍니다. 최신 턴까지 필요하면 처음 기기에서 `/tensei:upload` 로 먼저 올리세요.
</details>

<details>
<summary><b>자동 백업 간격은 어떻게 바꾸나요?</b></summary>

`tensei config --interval <분>` (0 은 끄기, 그 밖에는 15~1440), 또는 대시보드의 기기 설정.
</details>

<details>
<summary><b>저장소에서 지울 수 있나요?</b></summary>

`tensei delete session <ID | ID 앞부분 | 제목 앞부분>`, `tensei delete machine <이름>`, 또는 대시보드에서. 둘 다 확인을 받습니다. 지운 세션은 직접 다시 올리기 전에는 다시 올라오지 않습니다. Git 이력에는 (암호화된) 예전 파일이 남습니다.
</details>

<details>
<summary><b>업데이트는 어떻게 하나요?</b></summary>

```bash
claude plugin marketplace update tensei
claude plugin update tensei@tensei
npm install -g github:202021042khj/tensei-plugin
```

그다음 Claude Code 를 다시 시작하세요. `tensei rekey` 는 모든 기기를 업데이트한 뒤에 실행하세요.
</details>

## 🧰 문제 해결

먼저 `tensei status` 를 실행하세요.

| 문제 | 해결 |
|---|---|
| `gh`·`glab` 이 없거나 로그인하지 않음 | 둘을 구분해 알려 줍니다. 터미널에서는 `tensei init`·`join` 이 토큰을 대신 물어봅니다. |
| `GITLAB_HOST_AMBIGUOUS` | `--host <GitLab 주소>` 를 붙이세요. |
| `BRANCH_PROTECTED` | *Maintainer* 역할을 쓰거나, 기본 브랜치에 Developers 푸시를 허용하세요. |
| 회사 서버의 TLS 오류 | `NODE_EXTRA_CA_CERTS` 에 회사 CA 파일을 지정하세요. |
| `FOLDER_NOT_EMPTY` | `<경로>/tensei` 를 쓰거나 `--force`. |
| `FOLDER_BUSY`, `FOLDER_NOT_WRITABLE`, `FOLDER_UNREACHABLE` | 동기화 프로그램과 경로를 확인하세요. 대시보드는 절대 경로가 필요하고 `~` 는 풀어 줍니다. |
| 백그라운드 업로드 실패 | `~/.tensei/logs/upload.log` 를 보세요 (키·토큰은 남기지 않습니다). |

<details>
<summary><b>전체 명령</b></summary>

Claude Code 에서:

| 명령 | 하는 일 |
|---|---|
| `/tensei` | 대시보드를 엽니다 (입력했을 때만). |
| `/tensei:list [기기]` | 다른 기기의 세션 목록을 보여 주고, 번호를 고르면 이어받습니다. 말로 해도 됩니다. |
| `/tensei:upload [제목]` | 지금 이 대화를 바로 올립니다. 제목을 붙일 수 있습니다. |
| `/tensei:stop` | 대시보드를 끄고 포트를 비웁니다(대시보드의 *끄기* 도 같음). 백업은 계속됩니다. |

터미널에서:

```bash
tensei status
tensei machines
tensei list 회사PC
tensei pull 회사PC <세션> [--cwd <이 기기의 프로젝트 경로>]
tensei take <세션>                         # 대화는 두고 바통만 가져오기
tensei link                               # 다른 기기를 연결할 연결 코드 보기
tensei join --machine <이름> [--store <폴더>] [--host <GitLab 호스트>]
tensei rekey                              # 암호화 키 바꾸기
tensei upload [세션] [--title "제목"]       # 지금 올리기
tensei config --interval 60               # 자동 백업 간격(분). 0 = 끄기, 15~1440
tensei config --lang auto                 # 메시지 언어: ko | en | auto
tensei delete session <세션>               # 저장소에서 세션 하나 지우기
tensei delete machine <기기>               # 기기 하나의 백업 모두 지우기
```
</details>

<details>
<summary><b>프로젝트 구조</b></summary>

```
.claude-plugin/plugin.json       플러그인 정보 (version)
hooks/hooks.json                 Stop, SessionEnd, SessionStart 훅
skills/                          /tensei, /tensei:list, /tensei:upload, /tensei:stop
bin/tensei.mjs                   CLI 와 훅 진입점
bin/mcp-server.mjs               MCP 서버 (의존성 없음)
lib/ui-server.mjs, ui/           로컬 대시보드
lib/core.mjs, lib/core/          백업·목록·복원·바통·암호화·조각·지우기 (core.mjs 는 바깥에 보이는 이름만 내보냄)
lib/uploader.mjs, lib/upload/    대기열·백그라운드 업로드·간격·훅·직접 올리기
lib/stores.mjs, lib/stores/      저장소 어댑터: folder / github / gitlab, 토큰
lib/local.mjs, lib/errors.mjs    로컬 파일·잠금·로그, 오류 코드
lib/i18n.mjs, lib/messages/      메시지 언어와 문구 (en, ko)
test/unit/, test/e2e/            영역마다 하나인 node:test 파일 (가짜 GitHub/GitLab, 임시 HOME). 도우미는 test/helpers/
scripts/run-tests.mjs            테스트 실행기: 테스트 파일마다 따로 프로세스로 돌림
```
</details>

## 🤝 기여하기

이슈와 PR 을 환영합니다.

```bash
npm test                 # 단위 + e2e 테스트. 네트워크를 쓰지 않고, 실제 ~/.tensei 를 건드리지 않습니다
npm run test:unit        # 단위 테스트만
npm run test:e2e         # e2e 테스트만
npm test -- rename       # 경로에 "rename" 이 든 테스트 파일만
node --test test/e2e/rename.test.mjs  # 파일 하나를 바로
npm run typecheck  # JSDoc 타입 검사 (tsc, checkJs). 개발용 TypeScript 는 먼저 npm install 로 설치합니다
```

테스트 파일마다 따로 프로세스로 돌기 때문에 한 파일이 실패해도 나머지는 계속 돌고, 마지막에 통과·실패한 파일을 정리해 보여 줍니다. e2e 파일을 몇 개씩 함께 돌릴지는 `TENSEI_TEST_JOBS` 로 정합니다. 테스트 구성은 [test/README.md](test/README.md) 를 보세요.

`main` 은 보호되어 있으니 브랜치에서 PR 을 올리세요. 커밋 메시지(Squash 로 합치면 PR 제목)는 [Conventional Commits](https://www.conventionalcommits.org/) 형식으로 씁니다: `feat: …`, `fix: …`, 호환이 깨지면 `feat!: …`. [release-please](https://github.com/googleapis/release-please) 가 이를 모아 두 버전 파일을 올리고 릴리스 노트를 쓴 릴리스 PR 을 열고, 그 PR 을 합치면 릴리스 태그가 붙습니다. `CHANGELOG.md` 와 버전은 손으로 고치지 마세요.

## 📄 라이선스

[MIT](LICENSE)

---

<sub>tensei 는 Claude Code 용 독립 오픈소스 프로젝트이며 Anthropic 이 만들거나 보증·지원하지 않습니다. Claude 와 Claude Code 는 Anthropic 의 상표입니다.</sub>
