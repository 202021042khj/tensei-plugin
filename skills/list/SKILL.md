---
name: list
description: List and resume Claude Code sessions from the user's other computers. Use when the user asks for another computer's sessions ("회사PC 세션 목록 불러와줘", "show sessions from my laptop"), wants to continue a conversation they had on a different machine, or asks who holds a session's baton.
argument-hint: "[machine]"
---

# Tensei — resume a session from another computer

Answer in the language the user writes to you in. Tool results and hook messages come in the user's language (Korean or English; English when it cannot be told, or `tensei config --lang`); relay them in the user's language, keeping names, numbers, paths and commands as they are. Titles are the user's own data: show them as they are.

Each computer backs its sessions up (encrypted) to the user's own store: automatically once per interval (default one hour, all changed sessions in one commit; `tensei config --interval <minutes>`, 0 = off), when a session ends, and immediately on `/tensei:upload` or `tensei upload`. Each session has a **baton**: only the computer holding it backs the session up, so the conversation never forks silently. `/tensei` opens the dashboard, where the same can be done by clicking.

If the user typed `/tensei:list` with a computer name, it is here: "$ARGUMENTS". Use it as the machine (step 1 still applies). If it is empty, take the machine from the user's request; if they named none, call `tensei_machines` and ask which computer, unless only one other computer is listed.

## Listing

1. If the user's machine name might not match exactly, call `tensei_machines` first and map their words to a listed name (say which one you picked).
2. Call `tensei_list_sessions` with that machine.
3. Show a numbered list, newest first: time, project folder (last part of `cwd`), title, message count, and the baton holder when it is not that machine. Keep IDs out of the main text; the user picks by number.
   A session that came over from another computer has `from`; mention it briefly ("from <from>"). Sessions that moved on to another computer are hidden (that computer's list has the current copy); if the tool adds a line saying so, pass it on in one line.
4. If many sessions have no title (`(no title)` / `(제목 없음)`) or a long first prompt as the title (`titleSource` `first-message` or `none`), add one short line after the list: sessions can be named with `/rename <title>` in Claude Code (picked up at the next backup) or `/tensei:upload <title>` (uploads now), or renamed in the dashboard (`/tensei`) on the computer that uploaded them.

## Titles

A session title comes from, in order: a title set with tensei (`/tensei:upload <title>`, `tensei upload <session> --title`, the dashboard; `titleSource` `tensei`, kept by later backups), Claude Code `/rename` (`rename`), a title or summary Claude Code generated (`ai`, `summary`), the first prompt (`first-message`), else no title (`none`; shown as `(no title)` or `(제목 없음)` in the user's message language). Sessions uploaded by older versions have no `titleSource`. If the user asks to rename a session, tell them these options; do not edit the store yourself.

## Resuming

Only after the user picks a session:

1. If its `cwd` does not exist on this computer, ask where the project lives here and pass it as `targetCwd`.
2. Call `tensei_restore_session`.
3. Tell the user to run the returned `command` in a new terminal. That opens the original conversation itself, not a summary: the full transcript is restored.
   If the result has `cwdNote`, the folder path contains characters a shell would interpret, so `command` has no `cd`: tell the user to change to `cwd` themselves first, and never build a `cd` command from that path yourself.
   Also say how old the backup is (`lastBackupAge`, e.g. "last backup: 12 minutes ago" / "마지막 백업: 12분 전"). Backups are not taken every turn, so the other computer's last turns may be missing. If the result has a `note`, pass it on: to get those turns, upload on the other computer first (`/tensei:upload`, `tensei upload`, or Upload now (지금 올리기) in its dashboard) and resume again.
4. Remind them that the files on disk come from this computer. If the other computer changed code, they should pull it (for example with git) before continuing.

The current conversation cannot be swapped for the restored one; the user continues it in the new terminal.

## Baton warnings

If a hook message says the baton is on another computer, continuing here forks the conversation. Offer `tensei_restore_session` to bring the latest copy here, or `tensei_take_baton` if the user is sure this computer has the latest.

## Key changed warnings

If a hook or tool says the store's encryption key changed (`The store's encryption key has changed` / `저장소의 암호화 키가 바뀌었습니다`) or that this computer has no key, another computer ran `tensei rekey` (or turned on encryption). This computer uploads nothing until it reconnects. Tell the user to get the new connect code on the computer that changed the key (`tensei link` or Connect another computer (다른 PC 연결) in its dashboard), then run `tensei join --machine <this computer's existing name>` here and paste the code when asked. Do not suggest `init` or a new repository.

## Deleted sessions and computers

If a hook or tool says `This session was deleted from the store elsewhere` (`이 세션은 다른 곳에서 삭제되어 자동 백업하지 않습니다`), this session's backup was deleted from the store (on any computer). Automatic backup skips it; if the user wants it backed up again, `/tensei:upload` (or `tensei upload <session id>`) uploads it from scratch and lifts the deletion. If it says `This PC's backups were deleted from the store` (`이 PC의 기록이 저장소에서 삭제되었습니다`), this computer's backups were deleted and it uploads, resumes and takes nothing until the user runs `tensei join --machine <this computer's name>` with a connect code from `tensei link`.

Deleting backups is only for the user to do: `tensei delete session <id | title prefix> [--machine <name>]`, `tensei delete machine <name>`, or the dashboard. It removes backups from the store, never transcripts in `~/.claude/projects`, and GitHub/GitLab history keeps the deleted files (encrypted). There is no MCP tool for it; if asked, tell the user the command and let them run it. Never run it on your own initiative.

## Setup

If a tool says the store is not configured, first ask whether another computer already backs up to Tensei. The answer decides the path.

The `tensei` command comes from `npm install -g github:202021042khj/tensei-plugin`. If the user gets "command not found", have them run that once on this computer first.

**Another computer already uses Tensei:** do not suggest a fresh `init` or a new repository. Tell the user to:

1. On that computer, run `tensei link`, or click Connect another computer (다른 PC 연결) in its dashboard. It shows a command and a **connect code** (one line starting with `tensei-secret:v1:`).
2. On this computer, run `tensei join --machine <name for this computer>` in their own terminal (add `--store "<path of the same synced folder here>"` for a folder store). When it asks for the connect code, paste it and press Enter; the input is hidden. Alternatively, type `/tensei` here (or run `tensei ui`) to open the dashboard, choose I already use it on another computer (다른 PC에서 이미 쓰고 있어요), and paste the code.
3. Look for `connected to the existing store, can read <names>'s backups` (`기존 저장소에 연결, <names> 의 기록을 읽을 수 있음`). Once it appears, list those machines' sessions.

The connect code contains the encryption key. Never ask the user to paste it into this chat, never put it on a command line (no `--key`, no code as an argument: shell history keeps it), and never run `tensei join` yourself with the code. `join` only connects: it never creates a repository and refuses a code whose key cannot read the existing backups. If init says the repository already has backups, the user ran `init` instead of `join`: send them back to step 1.

**This is the first computer:** tell the user to run one of these (pick one backend):

```
tensei init --machine <name> --backend github            # private repo <login>/tensei-sessions
tensei init --machine <name> --backend gitlab [--host gitlab.example.com]
tensei init --machine <name> --backend folder --store <synced folder>   # encrypted by default
```

Every backend is encrypted by default; `--no-encrypt` exists only for folder stores and prints a warning, so do not suggest it. For GitHub/GitLab, recommend a token limited to the sessions repository in `TENSEI_GITHUB_TOKEN` / `TENSEI_GITLAB_TOKEN` (fine-grained token: Contents read/write, Metadata read) instead of the account-wide `gh` login; the README has the steps. `tensei status` shows which token source is used, never the token.

Then `tensei link` on that computer prints the command and connect code for each other computer. Install the plugin on the other computer first, then follow the steps above.

## Rotating the key

If the user thinks the key leaked or no longer trusts a connected computer, suggest `tensei rekey` (or the key change button (키 바꾸기) in the dashboard) on a computer that still works. It re-encrypts every computer's backups with a new key and prints a new connect code; every other computer must then `tensei join` again. Old Git history still holds data under the old key, so after a real leak a fresh repository is safest. Let the user run it themselves; never run it on your own initiative.
