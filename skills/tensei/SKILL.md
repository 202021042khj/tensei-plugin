---
name: tensei
description: List and resume Claude Code sessions from the user's other computers. Use when the user asks for another computer's sessions ("회사PC 세션 목록 불러와줘", "show sessions from my laptop"), wants to continue a conversation they had on a different machine, or asks who holds a session's baton.
---

# Tensei — resume a session from another computer

Every turn on each computer is backed up (encrypted) to the user's own store by this plugin's Stop hook. Each session has a **baton**: only the computer holding it backs the session up, so the conversation never forks silently.

## Listing

1. If the user's machine name might not match exactly, call `tensei_machines` first and map their words to a listed name (say which one you picked).
2. Call `tensei_list_sessions` with that machine.
3. Show a numbered list, newest first: time, project folder (last part of `cwd`), title, message count, and the baton holder when it is not that machine. Keep IDs out of the main text; the user picks by number.

## Resuming

Only after the user picks a session:

1. If its `cwd` does not exist on this computer, ask where the project lives here and pass it as `targetCwd`.
2. Call `tensei_restore_session`.
3. Tell the user to run the returned `command` in a new terminal. That opens the original conversation itself, not a summary: the full transcript is restored.
4. Remind them that the files on disk come from this computer. If the other computer changed code, they should pull it (for example with git) before continuing.

The current conversation cannot be swapped for the restored one; the user continues it in the new terminal.

## Baton warnings

If a hook message says the baton is on another computer, continuing here forks the conversation. Offer `tensei_restore_session` to bring the latest copy here, or `tensei_take_baton` if the user is sure this computer has the latest.

## Key changed warnings

If a hook or tool says the store's encryption key changed (`저장소의 암호화 키가 바뀌었습니다`) or that this computer has no key, another computer ran `tensei rekey` (or turned on encryption). This computer uploads nothing until it reconnects. Tell the user to get the new connect code on the computer that changed the key (`tensei link` or 다른 PC 연결 in its dashboard), then run `tensei join --machine <this computer's existing name>` here and paste the code when asked. Do not suggest `init` or a new repository.

## Setup

If a tool says the store is not configured, first ask whether another computer already backs up to Tensei. The answer decides the path.

The `tensei` command comes from `npm install -g github:202021042khj/tensei-plugin`. If the user gets "command not found", have them run that once on this computer first.

**Another computer already uses Tensei:** do not suggest a fresh `init` or a new repository. Tell the user to:

1. On that computer, run `tensei link`, or click 다른 PC 연결 in its dashboard. It shows a command and a **connect code** (one line starting with `tensei-secret:v1:`).
2. On this computer, run `tensei join --machine <name for this computer>` in their own terminal (add `--store "<path of the same synced folder here>"` for a folder store). When it asks for the connect code, paste it and press Enter; the input is hidden. Alternatively, run `tensei ui` here, choose 다른 PC에서 이미 쓰고 있어요, and paste the code.
3. Look for `기존 저장소에 연결, <names> 의 기록을 읽을 수 있음`. Once it appears, list those machines' sessions.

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

If the user thinks the key leaked or no longer trusts a connected computer, suggest `tensei rekey` (or 키 바꾸기 in the dashboard) on a computer that still works. It re-encrypts every computer's backups with a new key and prints a new connect code; every other computer must then `tensei join` again. Old Git history still holds data under the old key, so after a real leak a fresh repository is safest. Let the user run it themselves; never run it on your own initiative.
