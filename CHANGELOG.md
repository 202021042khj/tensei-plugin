# Changelog

<!--
버전을 올릴 때: .claude-plugin/plugin.json 과 package.json 의 version 을 같이 올리고, 맨 위에 "## <버전> - YYYY-MM-DD" 칸을 추가한다.
Claude Code 는 plugin.json 의 version 이 바뀌어야 설치된 플러그인을 새로 받는다.
tensei 사이트의 Download 페이지가 이 파일의 "- " 줄을 패치 노트로 보여 준다 (영어로 적는다).
-->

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
