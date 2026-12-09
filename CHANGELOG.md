# Changelog

<!--
버전을 올릴 때: .claude-plugin/plugin.json 과 package.json 의 version 을 같이 올리고, 맨 위에 "## <버전> - YYYY-MM-DD" 칸을 추가한다.
Claude Code 는 plugin.json 의 version 이 바뀌어야 설치된 플러그인을 새로 받는다.
tensei 사이트의 Download 페이지가 이 파일의 "- " 줄을 패치 노트로 보여 준다 (영어로 적는다).
-->

## 0.2.0 - 2026-12-09

- After each turn that actually uploads something, the Stop hook shows a one-line notice with the repository name and message count. Turns with nothing new stay silent, and the notice never includes the key or tokens
- Connecting another computer no longer puts the key on the command line. `tensei link` prints a single secret connect code, and `tensei join --machine <name>` reads it from a hidden prompt, stdin or `TENSEI_CONNECT`, so it stays out of shell history and process lists. `init --key` still works but warns
- The dashboard shows the join command and the connect code separately, and its join screen accepts the connect code (or an old `tensei init ... --key` line)
- New `tensei rekey` and a dashboard "Change key" action re-encrypt every computer's backups with a new key and print a new connect code. The switch happens in one step at the end, so a failure part-way leaves the old key and files working
- A computer still holding the old key detects the change and uploads nothing, with a message to reconnect using the new connect code
- Batons are now encrypted like everything else. Plaintext batons written by 0.1 are still read and get encrypted the next time they are written
- Commit messages are always `tensei: sync`, so they no longer reveal computer names, session IDs or message counts
- Synced-folder stores are encrypted by default. `--no-encrypt` opts out with a warning; existing unencrypted folders keep working, and `tensei rekey` can encrypt them
- `TENSEI_GITHUB_TOKEN` / `TENSEI_GITLAB_TOKEN` take priority over other tokens, so you can use a token limited to the sessions repository. `tensei status` and the dashboard show where the token comes from, never the token
- "Open in terminal" passes the folder as data instead of building a shell command from it, closing a command injection on Windows through crafted folder names
- Update every computer to 0.2.0 before running `tensei rekey`

## 0.1.2 - 2026-12-09

- Fix reading encrypted backups from GitHub. The contents API sometimes returns binary files re-encoded as text, which showed up as "decryption failed" even with the right key. Files are now read as git blobs
- `tensei machines` lists every computer even when one of them cannot be read, and says why for that one

## 0.1.1 - 2026-12-09

- `tensei init` on a second computer now asks whether another computer already uses Tensei, and joins that repository instead of starting a new one
- `init` refuses a repository that already holds another computer's backups unless you pass its key, so a second key is never created by mistake
- A wrong `--key` is caught before anything is saved, and `--key` never creates a missing repository
- Dashboard setup has a "Connect to an existing repository" mode that takes the pasted `tensei link` command
- Session detail in the dashboard can copy the resume command
- The marketplace is now named `tensei`, so the plugin installs as `tensei@tensei`. If you installed `tensei@tensei-local`, remove that marketplace and add this repository again

## 0.1.0 - 2026-12-08

- Per-turn backup from a Stop hook, uploading only the changed 256 KB chunk
- Baton check at session start, so one computer continues a session
- Local dashboard on 127.0.0.1 with a per-run access token
