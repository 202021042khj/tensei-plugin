**English** · [한국어](README.ko.md)

<div align="center">

# tensei

**Pick up your Claude Code sessions on your other computers.**
Encrypted backups to your own GitHub/GitLab repository or synced folder, with a baton so only one computer continues a session.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](package.json)
[![Node >= 18](https://img.shields.io/badge/node-%3E%3D18-339933.svg?logo=node.js&logoColor=white)](package.json)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-d97757.svg)](.claude-plugin/plugin.json)

<!-- TODO: add a dashboard screenshot or GIF at docs/assets/dashboard.png -->
<img src="docs/assets/dashboard.png" alt="tensei dashboard" width="820">

</div>

---

## Why

`claude --resume` only continues conversations on the same computer. Start something on your work PC, and at home it is not there.

tensei backs up the **full original transcript** (not a summary) of each session to storage you own, and restores it on another of your computers with the paths fixed up. The original computer can be switched off. There is no tensei server: your conversations only go to your repository or folder.

## Quick start

On **each** computer, install the plugin and the CLI:

```bash
claude plugin marketplace add 202021042khj/tensei-plugin
claude plugin install tensei@tensei
npm install -g github:202021042khj/tensei-plugin
```

On the **first** computer, pick a store and get a connect code:

```bash
tensei init --machine work-pc --backend github   # or: --backend gitlab [--host gitlab.example.com]
                                                  # or: --backend folder --store "D:/Sync/tensei"
tensei link                                       # prints the join command and a secret connect code
```

On the **other** computer, join (the connect code is read from a hidden prompt):

```bash
tensei join --machine home-pc                     # folder stores: add --store "<same folder on this PC>"
```

Done. In Claude Code, type `/tensei` for the dashboard, or ask *"show sessions from work-pc"*.

> The connect code is a secret. Never pass it as a command-line argument or paste it into chat, mail or issues. Outside a terminal, `tensei join` reads it from stdin or `TENSEI_CONNECT`.

## Features

- **Automatic backup**: a Stop hook notes which sessions changed; once the interval has passed (default 60 minutes) every changed session of this computer goes up in **one commit**. A SessionEnd hook makes sure the last turns are not left behind.
- **Upload on demand**: `/tensei:upload [title]`, `tensei upload [session]`, or "Upload now" in the dashboard.
- **Resume anywhere**: `/tensei:list [computer]` or plain words, pick a number, and the whole transcript is restored on this computer.
- **Baton**: one session is continued by one computer at a time. A computer without the baton warns instead of uploading, so conversations never silently fork or overwrite each other.
- **Encrypted by default**: AES-256-GCM for chunks, session lists and batons, brotli-compressed first.
- **Small history**: transcripts are split into 256 KB chunks and only changed chunks are uploaded.
- **Local dashboard**: devices, sessions, preview, resume, settings, key change, deletion.
- **Key rotation**: `tensei rekey` re-encrypts every computer's backups and switches in a single step at the end.
- **MCP tools** for Claude: list, restore, take baton, upload, machines, open dashboard.
- **English or Korean** messages, following the language you use in Claude Code (`tensei config --lang ko|en|auto`).

## How it works

```mermaid
flowchart LR
  A["Claude Code<br/>(this computer)"] -->|Stop / SessionEnd hook| B["changed sessions<br/>256 KB chunks"]
  B -->|brotli + AES-256-GCM<br/>one commit per interval| C[("your repo<br/>or synced folder")]
  C -->|/tensei:list, restore| D["other computer<br/>~/.claude/projects"]
  D -->|takes the baton| E["claude --resume"]
```

1. After each turn the Stop hook records the session as changed. When the interval is up, changed chunks are compressed, encrypted and committed together (the commit message is always `tensei: sync`).
2. On another computer you list sessions, pick one, and tensei writes the transcript to `~/.claude/projects/<folder>/<session>.jsonl`, with the working folder converted for that computer.
3. Resuming takes the baton, so the first computer stops uploading that session until it takes it back (`tensei take`).

## Storage options

| Backend | Where | Auth |
|---|---|---|
| `github` | Your private GitHub repo (default `<you>/tensei-sessions`) | `TENSEI_GITHUB_TOKEN` (recommended) → `GITHUB_TOKEN` / `GH_TOKEN` → logged-in `gh` |
| `gitlab` | Your private GitLab project, group projects included; self-hosted via `--host` | `TENSEI_GITLAB_TOKEN` (recommended) → `GITLAB_TOKEN` → logged-in `glab` |
| `folder` | A folder synced between your computers (Syncthing, NAS, cloud drive) | none |

A token saved from the dashboard or a setup prompt (`~/.tensei/tokens.json`, readable only by you) is used before all of these. GitHub/GitLab stores are always encrypted and public repositories are refused. Folder stores are encrypted by default (`--no-encrypt` opts out with a warning).

## Dashboard

```bash
tensei ui      # or type /tensei in Claude Code
```

A local web app on `127.0.0.1:4377`, protected by a per-run access token. English by default, Korean optional (the choice is remembered). Left rail: **Devices**, **Add device**, **Settings**.

- **Devices**: every computer with an OS icon (this one is labelled *This Mac* or *This PC*) in a 1 to 3 column grid. Next to sort, per-device settings (Mac / PC / Device settings): rename a device (one commit; other computers pick up the new name), automatic backup on/off and interval for any device (others apply it on their next run), delete.
- **Sessions**: read-only preview of the last conversation, facts, activity log, title, working folder, delete. *Resume* / *Restore again* asks you to confirm the working folder, suggesting a path converted for this computer (e.g. `/Users/a/x` → `C:\Users\b\x`) or *Use original path*. Cancel does nothing.
- **Add device**: shows the join command and the connect code separately.
- **Settings**: account, token change (shows only its source and last 4 characters), store change, encryption key change (type `rekey` to confirm), language.

The tensei website's Dashboard button checks `GET /ping` on `127.0.0.1:4377` and opens the running dashboard in a new tab through `/launch`; if it is not running, it shows how to start it (`/tensei` or `tensei ui`).

## Security & privacy

- **Encryption**: the key is created on first setup at `~/.tensei/key` and only travels inside the connect code. Only ciphertext reaches the store.
- **What is visible in the store**: the folder layout (`machines/<computer name>/sessions/<session ID>/…`), file sizes and commit times. Transcripts, titles, session lists, batons, settings and each device's OS and home folder are encrypted. Commit messages are always `tensei: sync`.
- **Only transcripts move**: tensei reads and writes only `~/.claude/projects/<folder>/<session>.jsonl`. It never touches Claude credentials, logins or settings.
- **Scoped tokens**: use a fine-grained GitHub token limited to the sessions repo (Contents: read and write, Metadata: read), or a GitLab project access token (Maintainer, `api`). Tokens are never printed; `tensei status` and the dashboard show only where the token comes from.
- **Git history is permanent**: if a key may have leaked, run `tensei rekey` and consider recreating the repository.

## Using it at work

tensei is for **your own account on your own devices**. It is not for sharing an account or working around usage limits.

On Claude Team or Enterprise, conversations belong to your organisation. Check its policy before copying them anywhere; a company GitLab (`--backend gitlab --host <company host>`) keeps them in company storage. For a self-hosted GitLab, only `TENSEI_GITLAB_TOKEN` (or `GITLAB_TOKEN` when `GITLAB_HOST` names that server) is sent, never the `glab` login.

## FAQ

**Is this Remote Control?** No. Remote Control drives a running session; tensei moves the transcript so you can resume it elsewhere, even with the first computer off.

**How do I change the backup interval?** `tensei config --interval <minutes>` (0 = off, otherwise 15 to 1440) or the device settings in the dashboard.

**Can I delete things from the store?** `tensei delete session <id | id prefix | title prefix>` and `tensei delete machine <name>`, or from the dashboard. Both ask for confirmation.

**How do I update?** `claude plugin marketplace update tensei`, then `claude plugin update tensei@tensei`, restart Claude Code, and reinstall the CLI. Update every computer before running `tensei rekey`.

**Are repeated images deduplicated?** Not yet. Each chunk is compressed and encrypted on its own; images are never stripped.

## Troubleshooting

Run `tensei status` first. Common cases:

- **`gh` / `glab` not installed** and **not logged in** are reported separately. In a terminal, `tensei init` / `join` prompt for a token (hidden input), check it, save it and continue.
- **GitLab**: `GITLAB_HOST_AMBIGUOUS` (pass `--host`), `BRANCH_PROTECTED` (Maintainer role, or let Developers push), TLS errors on company servers (`NODE_EXTRA_CA_CERTS`).
- **Synced folder**: `FOLDER_NOT_EMPTY` (use `<path>/tensei` or `--force`), `FOLDER_BUSY` (sync client lock, retried), `FOLDER_NOT_WRITABLE`, `FOLDER_UNREACHABLE`, `FOLDER_PARENT_MISSING`, `FOLDER_EMPTY_ON_JOIN`. The dashboard needs an absolute path; `~` is expanded.
- Background upload errors go to `~/.tensei/logs/upload.log`.

The full reference (tokens, rekey, titles, intervals, renaming, deletion, layout) is in [README.ko.md](README.ko.md) and [CHANGELOG.md](CHANGELOG.md).

## Contributing

Issues and pull requests are welcome.

```bash
npm test        # unit + end-to-end tests
```

When releasing, bump `version` in both `package.json` and `.claude-plugin/plugin.json` and add a `## <version> - YYYY-MM-DD` entry at the top of `CHANGELOG.md`.

## License

MIT (see `package.json`).

---

tensei is an independent open-source project. It is not made, endorsed or supported by Anthropic. Claude and Claude Code are trademarks of Anthropic.
