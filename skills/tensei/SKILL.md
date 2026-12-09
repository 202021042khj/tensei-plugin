---
name: tensei
description: List and resume Claude Code sessions from the user's other computers. Use when the user asks for another computer's sessions ("회사PC 세션 목록 불러와줘", "show sessions from my laptop"), wants to continue a conversation they had on a different machine, or asks who holds a session's baton.
---

# Tensei — resume a session from another computer

Every turn on each computer is backed up to a shared folder by this plugin's Stop hook. Each session has a **baton**: only the computer holding it backs the session up, so the conversation never forks silently.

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

## Setup

If a tool says the store is not configured, first ask whether another computer already backs up to Tensei. The answer decides the path.

The `tensei` command comes from `npm install -g github:202021042khj/tensei-plugin`. If the user gets "command not found", have them run that once on this computer first.

**Another computer already uses Tensei:** do not suggest a fresh `init` or a new repository. Tell the user to:

1. On that computer, run `tensei link`, or click 다른 PC 연결 in its dashboard.
2. Type the printed command on this computer, replacing `<다른-PC-이름>` with a name for this computer. Alternatively, run `tensei ui` here, choose 다른 PC에서 이미 쓰고 있어요, and paste the command.
3. Look for `기존 저장소에 연결, <names> 의 기록을 읽을 수 있음`. Once it appears, list those machines' sessions.

Because the command contains `--key`, init only connects. It never creates a repository, and it refuses a key that cannot read the existing backups. If init says the repository already has backups, the user ran it without the key: send them back to step 1.

**This is the first computer:** tell the user to run one of these (pick one backend):

```
tensei init --machine <name> --backend github            # private repo <login>/tensei-sessions, uses `gh` login
tensei init --machine <name> --backend gitlab [--host gitlab.example.com]   # uses GITLAB_TOKEN
tensei init --machine <name> --backend folder --store <synced folder> --encrypt
```

Then `tensei link` on that computer prints the command for each other computer. Install the plugin on the other computer first, then follow the steps above. The command contains the encryption key: tell the user to type it there themselves, not paste it into chats or issues, and never repeat the key in your reply.
