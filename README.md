<p align="center">
  <img src="docs/assets/banner.jpg" alt="tensei — pick up your Claude Code sessions on your other devices" width="100%">
</p>

<p align="center">
  <a href="https://github.com/202021042khj/tensei-plugin/releases"><img src="https://img.shields.io/github/v/release/202021042khj/tensei-plugin?label=release&color=e5322d" alt="Latest release"></a>
  <a href="https://github.com/202021042khj/tensei-plugin/actions/workflows/ci.yml"><img src="https://github.com/202021042khj/tensei-plugin/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <a href="package.json"><img src="https://img.shields.io/badge/node-%E2%89%A518-339933.svg?logo=node.js&logoColor=white" alt="Node 18 or newer"></a>
  <a href=".claude-plugin/plugin.json"><img src="https://img.shields.io/badge/Claude%20Code-plugin-d97757.svg" alt="Claude Code plugin"></a>
  <img src="https://img.shields.io/badge/dependencies-0-success.svg" alt="No dependencies">
</p>

<p align="center">
  <b>English</b> · <a href="README.ko.md">한국어</a>
  <br>
  <a href="#-quick-start">Quick start</a> ·
  <a href="#-features">Features</a> ·
  <a href="#-how-it-works">How it works</a> ·
  <a href="#-dashboard">Dashboard</a> ·
  <a href="#-security--privacy">Security</a> ·
  <a href="#-faq">FAQ</a>
</p>

---

`claude --resume` only continues conversations on the computer they started on. Begin something on your work PC and, at home, it isn't there.

**tensei** (転生, *rebirth*) backs up the **full original transcript** of each Claude Code session (not a summary) to storage **you** own, and brings it back on your other device with the paths fixed up. The first device can be switched off. There is no tensei server: your conversations only ever go to your own repository or folder, encrypted.

<table>
  <tr>
    <td width="33%" valign="top">
      <h3>🔐 Encrypted</h3>
      AES-256-GCM after brotli compression. Only ciphertext reaches the store; the key never leaves your devices except inside a connect code.
    </td>
    <td width="33%" valign="top">
      <h3>🗂 Your storage</h3>
      A private GitHub repo, a GitLab project (self-hosted too) or any synced folder. No account with us, because there is no "us".
    </td>
    <td width="33%" valign="top">
      <h3>🏃 One baton</h3>
      One device continues a session at a time, so conversations never silently fork or overwrite each other.
    </td>
  </tr>
</table>

## 🚀 Quick start

**1. On each device**, install the plugin and the CLI:

```bash
claude plugin marketplace add 202021042khj/tensei-plugin
claude plugin install tensei@tensei
npm install -g github:202021042khj/tensei-plugin
```

**2. On the first device**, pick a store and get a connect code:

```bash
tensei init --machine work-pc --backend github   # or --backend gitlab [--host gitlab.example.com]
                                                  # or --backend folder --store "D:/Sync/tensei"
tensei link                                       # prints the join command and a secret connect code
```

**3. On every other device**, join. The connect code is read from a hidden prompt:

```bash
tensei join --machine home-pc                     # folder stores: add --store "<same folder on this device>"
```

That's it. In Claude Code, type **`/tensei`** for the dashboard, or just ask *"show sessions from work-pc"*.

> [!IMPORTANT]
> The connect code contains your encryption key. Never pass it as a command-line argument or paste it into chats, mail or issues. Outside a terminal, `tensei join` reads it from stdin or `TENSEI_CONNECT`.

> [!TIP]
> No `gh` or `glab`? `tensei init` and `tensei join` ask for a token right in the terminal (hidden input), check it and carry on.

## ✨ Features

| | |
|---|---|
| **Automatic backup** | A Stop hook notes which sessions changed. Once the interval has passed (60 minutes by default) every changed session on this device goes up in **one commit**. A SessionEnd hook makes sure the last turns are not left behind. |
| **Upload now** | `/tensei:upload [title]`, `tensei upload [session]`, or *Upload now* in the dashboard. |
| **Resume anywhere** | `/tensei:list [device]` or plain words, pick a number, and the whole transcript is restored on this device, with the working folder converted for it. |
| **Baton** | A device without the baton warns instead of uploading. `tensei take` takes it back. |
| **Small history** | Transcripts are split into 256 KB chunks; only changed chunks are uploaded. |
| **Local dashboard** | Devices with OS icons, sessions, chat preview, resume, titles, settings, key change, deletion. |
| **Key rotation** | `tensei rekey` re-encrypts every device's backups and switches over in one step at the end. |
| **MCP tools** | Claude can list, restore, take the baton, upload, list devices and open the dashboard. |
| **Your language** | Messages follow the language you use in Claude Code: English or Korean (`tensei config --lang ko\|en\|auto`). |
| **Zero dependencies** | Plain Node.js 18+, nothing to `npm install` beyond the CLI itself. |

## 🧭 How it works

```mermaid
flowchart LR
  A["Claude Code<br/>work-pc"] -->|Stop / SessionEnd hook| B["changed sessions<br/>256 KB chunks"]
  B -->|brotli + AES-256-GCM<br/>one commit per interval| C[("your repo<br/>or synced folder")]
  C -->|/tensei:list · resume| D["home-pc<br/>~/.claude/projects"]
  D -->|takes the baton| E["claude --resume"]
```

1. After each turn the Stop hook records the session as changed. When the interval is up, changed chunks are compressed, encrypted and committed together. The commit message is always `tensei: sync`.
2. On another device you list sessions and pick one. tensei writes the transcript to `~/.claude/projects/<folder>/<session>.jsonl`, converting the working folder for that device (it suggests one, and you confirm it).
3. Resuming takes the baton, so the first device stops uploading that session until it takes it back.

## 🗄 Storage options

| Backend | Where | Auth |
|---|---|---|
| `github` | Your private GitHub repo (default `<you>/tensei-sessions`) | `TENSEI_GITHUB_TOKEN` (recommended) → `GITHUB_TOKEN` / `GH_TOKEN` → logged-in `gh` |
| `gitlab` | Your private GitLab project, group projects included; self-hosted via `--host` | `TENSEI_GITLAB_TOKEN` (recommended) → `GITLAB_TOKEN` → logged-in `glab` |
| `folder` | A folder synced between your devices (Syncthing, NAS, cloud drive) | none |

A token saved from the dashboard or a setup prompt (`~/.tensei/tokens.json`, readable only by you) is used before all of these. GitHub and GitLab stores are always encrypted and public repositories are refused. Folder stores are encrypted by default (`--no-encrypt` opts out, with a warning).

## 🖥 Dashboard

```bash
tensei ui      # or type /tensei in Claude Code
```

A local web app on `127.0.0.1:4377`, protected by a per-run access token. English by default, Korean optional.

- **Devices**: every device with an OS icon; this one shows as *This Mac* or *This PC*. Per-device settings: rename (one commit; other devices pick the new name up), automatic backup interval for any device, delete.
- **Sessions**: a read-only preview of the last conversation, facts, activity log, title, working folder. *Resume* asks you to confirm the working folder and suggests one converted for this device (`/Users/a/x` → `C:\Users\b\x`), or *Use original path*. Cancel does nothing.
- **Add device**: the join command and the connect code, shown separately.
- **Settings**: account, token (only its source and last 4 characters are shown), store, encryption key, language.

The tensei website's *Dashboard* button finds a running dashboard on `127.0.0.1:4377` and opens it in a new tab; if none is running it shows how to start one.

<table>
  <tr>
    <td><img src="docs/assets/site-download.jpg" alt="tensei website: download page"></td>
    <td><img src="docs/assets/site-docs.jpg" alt="tensei website: dashboard docs"></td>
  </tr>
  <tr>
    <td align="center"><sub>Download page</sub></td>
    <td align="center"><sub>Docs</sub></td>
  </tr>
</table>

## 🛡 Security & privacy

- **Encryption**: the key is created on first setup at `~/.tensei/key` and only travels inside the connect code. Keep a copy somewhere safe: without it the backups cannot be read.
- **What the store can see**: the folder layout (`machines/<device>/sessions/<session ID>/…`), file sizes and commit times. Transcripts, titles, session lists, batons, settings and each device's OS and home folder are encrypted. Pick device names that don't reveal your real name or company.
- **Only transcripts move**: tensei reads and writes only `~/.claude/projects/<folder>/<session>.jsonl`. It never touches Claude credentials, logins or settings; sign in to Claude Code on each device yourself.
- **Scoped tokens**: use a fine-grained GitHub token limited to the sessions repo (*Contents: read and write*, *Metadata: read*), or a GitLab project access token (*Maintainer*, `api`). Tokens are never printed.
- **Git history is permanent**: if a key may have leaked, run `tensei rekey` and consider recreating the repository.
- **Updates run code**: plugin updates install whatever is on `main`. Read the [release notes](https://github.com/202021042khj/tensei-plugin/releases) first, or pin the CLI to a commit: `npm install -g github:202021042khj/tensei-plugin#<commit>`.

## 🏢 Using it at work

tensei is for **your own account on your own devices**. It is not for sharing an account or working around usage limits.

On Claude Team or Enterprise, conversations belong to your organisation: check its policy before copying them anywhere. A company GitLab (`--backend gitlab --host <company host>`) keeps them in company storage. For a self-hosted GitLab, only `TENSEI_GITLAB_TOKEN` (or `GITLAB_TOKEN` when `GITLAB_HOST` names that server) is sent, never your `glab` login.

## ❓ FAQ

<details>
<summary><b>Is this Remote Control?</b></summary>

No. Remote Control drives a running session. tensei moves the transcript so you can resume it elsewhere, even with the first device switched off.
</details>

<details>
<summary><b>Does my code come along?</b></summary>

No, only the conversation. Sync your code with git first.
</details>

<details>
<summary><b>How fresh is a backup on the other device?</b></summary>

Up to one interval old. When you resume, tensei says how old the backup is (*"last backup: 12 minutes ago (work-pc)"*). Need the latest turns? Run `/tensei:upload` on the first device before resuming.
</details>

<details>
<summary><b>How do I change the backup interval?</b></summary>

`tensei config --interval <minutes>` (0 turns it off, otherwise 15 to 1440), or the device settings in the dashboard.
</details>

<details>
<summary><b>How do I delete things from the store?</b></summary>

`tensei delete session <id | id prefix | title prefix>` or `tensei delete machine <name>`, or from the dashboard. Both ask for confirmation. Deleted sessions are not uploaded again unless you upload them yourself. Git history keeps the old (encrypted) files.
</details>

<details>
<summary><b>How do I update?</b></summary>

```bash
claude plugin marketplace update tensei
claude plugin update tensei@tensei
npm install -g github:202021042khj/tensei-plugin
```

Then restart Claude Code. Update every device before running `tensei rekey`.
</details>

## 🧰 Troubleshooting

Run `tensei status` first.

| Problem | What to do |
|---|---|
| `gh` / `glab` not installed or not logged in | Reported separately. In a terminal, `tensei init` / `join` ask for a token instead. |
| `GITLAB_HOST_AMBIGUOUS` | Pass `--host <your GitLab>`. |
| `BRANCH_PROTECTED` | Use the *Maintainer* role, or allow Developers to push to the default branch. |
| TLS errors on a company server | Point `NODE_EXTRA_CA_CERTS` at your company's CA file. |
| `FOLDER_NOT_EMPTY` | Use `<path>/tensei`, or `--force`. |
| `FOLDER_BUSY`, `FOLDER_NOT_WRITABLE`, `FOLDER_UNREACHABLE` | Check the sync client and the path. The dashboard needs an absolute path; `~` is expanded. |
| Background upload failed | See `~/.tensei/logs/upload.log` (keys and tokens are never logged). |

<details>
<summary><b>All commands</b></summary>

In Claude Code:

| Command | What it does |
|---|---|
| `/tensei` | Opens the dashboard (only when you type it). |
| `/tensei:list [device]` | Lists another device's sessions; pick a number to resume. Plain words work too. |
| `/tensei:upload [title]` | Uploads this conversation now, optionally with a title. |
| `/tensei:stop` | Stops the dashboard and frees its port (or *Stop* in the dashboard). Backups keep running. |

In a terminal:

```bash
tensei status
tensei machines
tensei list work-pc
tensei pull work-pc <session> [--cwd <project folder on this device>]
tensei take <session>                     # take the baton, keep the transcript
tensei link                               # show the connect code for another device
tensei join --machine <name> [--store <folder>] [--host <GitLab host>]
tensei rekey                              # change the encryption key
tensei upload [session] [--title "title"] # upload now
tensei config --interval 60               # automatic backup interval in minutes (0 = off, 15–1440)
tensei config --lang auto                 # message language: ko | en | auto
tensei delete session <session>           # delete one session from the store
tensei delete machine <device>            # delete one device's backups
```
</details>

<details>
<summary><b>Project layout</b></summary>

```
.claude-plugin/plugin.json       plugin manifest (version)
hooks/hooks.json                 Stop, SessionEnd and SessionStart hooks
skills/                          /tensei, /tensei:list, /tensei:upload, /tensei:stop
bin/tensei.mjs                   CLI and hook entry point
bin/mcp-server.mjs               MCP server (no dependencies)
lib/ui-server.mjs, ui/           local dashboard
lib/core.mjs, lib/core/          backup, list, restore, baton, encryption, chunks, deletion (core.mjs only re-exports the public names)
lib/uploader.mjs, lib/upload/    queue, background upload, interval, hooks, manual upload
lib/stores.mjs, lib/stores/      store adapters: folder / github / gitlab, tokens
lib/local.mjs, lib/errors.mjs    local files, locks and logs; error codes
lib/i18n.mjs, lib/messages/      message language and strings (en, ko)
test/unit/, test/e2e/            node:test files, one per area (mock GitHub/GitLab, temp HOME); helpers in test/helpers/
scripts/run-tests.mjs            test runner: runs each test file in its own process
```
</details>

## 🤝 Contributing

Issues and pull requests are welcome.

```bash
npm test                 # unit + end-to-end tests, no network, never touches your real ~/.tensei
npm run test:unit        # unit tests only
npm run test:e2e         # end-to-end tests only
npm test -- rename       # only test files whose path contains "rename"
node --test test/e2e/rename.test.mjs  # one file directly
npm run typecheck  # JSDoc type check (tsc, checkJs); run npm install first for the dev-only TypeScript
```

Each test file runs in its own process, so a failing file does not stop the others; the run ends with a list of passed and failed files. `TENSEI_TEST_JOBS` sets how many end-to-end files run at once. See [test/README.md](test/README.md) for how the tests are laid out.

`main` is protected: open a pull request from a branch. Write commit messages (or squash-merge PR titles) as [Conventional Commits](https://www.conventionalcommits.org/): `feat: …`, `fix: …`, `feat!: …` for breaking changes. [release-please](https://github.com/googleapis/release-please) turns them into a release PR that bumps both version files and writes the release notes; merging it tags the release. Don't edit `CHANGELOG.md` or the versions by hand.

## 📄 License

[MIT](LICENSE)

---

<sub>tensei is an independent open-source project for Claude Code. It is not made, endorsed or supported by Anthropic. Claude and Claude Code are trademarks of Anthropic.</sub>
