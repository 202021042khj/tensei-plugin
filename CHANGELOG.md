# Changelog

## [0.7.0](https://github.com/202021042khj/tensei-plugin/compare/v0.6.0...v0.7.0) (2026-12-15)


### Features

* slim transcripts before upload ([cc36852](https://github.com/202021042khj/tensei-plugin/commit/cc36852d6dd884e1fdaaff204621d44edf6dbe8d))
* slim transcripts before upload ([7c37d3f](https://github.com/202021042khj/tensei-plugin/commit/7c37d3f3f01bc194f35a6f9dea88af562d76169c))


### Bug Fixes

* (test) make the deletion record plaintext check robust ([3688791](https://github.com/202021042khj/tensei-plugin/commit/3688791ba1f3faf6505a04eed3a3c8a1908f08bf))

## [0.6.0](https://github.com/202021042khj/tensei-plugin/compare/v0.5.0...v0.6.0) (2026-12-15)


### Features

* list a taken-over session only under the device that holds its … ([470321a](https://github.com/202021042khj/tensei-plugin/commit/470321a1499c5b3758a5b5261995bd0282f93351))
* list a taken-over session only under the device that holds its baton ([19983e6](https://github.com/202021042khj/tensei-plugin/commit/19983e6f9951aea51f134128e64f2b2a2657dc42))

## [0.5.0](https://github.com/202021042khj/tensei-plugin/compare/v0.4.1...v0.5.0) (2026-12-15)


### ⚠ BREAKING CHANGES

* sessions uploaded in the new packed format cannot be read by tensei 0.4 or older. Update tensei on every computer.

### Features

* pack large sessions, split commits, exclude sessions, show store size and compact history ([9022f58](https://github.com/202021042khj/tensei-plugin/commit/9022f5880e20b8e5d9432723dc9c369e5e417698))


### Bug Fixes

* show folder store size without an empty recommended limit / spli… ([4675e59](https://github.com/202021042khj/tensei-plugin/commit/4675e59ab55026360607e6e49df531aed46eec65))
* show folder store size without an empty recommended limit / split unit and e2e tests into node:test files with shared helpers and a runner ([645383e](https://github.com/202021042khj/tensei-plugin/commit/645383ead6da6f9f5b8673a20fa666e8c520b937))

## [0.4.1](https://github.com/202021042khj/tensei-plugin/compare/v0.4.0...v0.4.1) (2026-12-14)


### Bug Fixes

* say when a device has no Claude Code conversations instead of 'a… ([8f70e41](https://github.com/202021042khj/tensei-plugin/commit/8f70e413f0c91bf6bb8a54961ada4637f24ca75c))
* say when a device has no Claude Code conversations instead of 'all uploaded' ([172c4ee](https://github.com/202021042khj/tensei-plugin/commit/172c4ee88c85cec6f67fc4c19a50d84b1cc7feda))

## [0.4.0](https://github.com/202021042khj/tensei-plugin/compare/v0.3.0...v0.4.0) (2026-12-14)


### Features

* (docs) redesign README with banner, screenshots and Korean version ([1953969](https://github.com/202021042khj/tensei-plugin/commit/195396914d615cf07408f238ed28a80a91cd55a7))
* device info, dashboard launch endpoints and clearer connect errors ([0bd6790](https://github.com/202021042khj/tensei-plugin/commit/0bd6790d1424bd542e1934740967681cbc144f0c))
* device info, dashboard launch endpoints and clearer connect errors ([e860785](https://github.com/202021042khj/tensei-plugin/commit/e860785ebf3805a93c23a8dcceda8bfa3188e49e))
* stop the dashboard from the dashboard or with /tensei:stop ([7881e03](https://github.com/202021042khj/tensei-plugin/commit/7881e03d336a77ee2f08543f115122738d3e38fa))
* stop the dashboard from the dashboard or with /tensei:stop ([cd788c1](https://github.com/202021042khj/tensei-plugin/commit/cd788c12b718cc450fa1cfd390ef5094b7261ba2))


### Bug Fixes

* make e2e work paths follow the OS so tests pass on Linux and macOS ([e20a9cd](https://github.com/202021042khj/tensei-plugin/commit/e20a9cdca79ba31417b1ec0e877d99a6b4042da4))
* make e2e work paths follow the OS so tests pass on Linux and macOS ([cdef797](https://github.com/202021042khj/tensei-plugin/commit/cdef797ac21bca4822a4a92724094fc74a8b3da2))

## [0.3.0](https://github.com/202021042khj/tensei-plugin/compare/tensei-v0.2.0...tensei-v0.3.0) (2026-12-11)


### Features

* (docs) redesign README with banner, screenshots and Korean version ([1953969](https://github.com/202021042khj/tensei-plugin/commit/195396914d615cf07408f238ed28a80a91cd55a7))
* device info, dashboard launch endpoints and clearer connect errors ([0bd6790](https://github.com/202021042khj/tensei-plugin/commit/0bd6790d1424bd542e1934740967681cbc144f0c))
* device info, dashboard launch endpoints and clearer connect errors ([e860785](https://github.com/202021042khj/tensei-plugin/commit/e860785ebf3805a93c23a8dcceda8bfa3188e49e))


### Bug Fixes

* make e2e work paths follow the OS so tests pass on Linux and macOS ([e20a9cd](https://github.com/202021042khj/tensei-plugin/commit/e20a9cdca79ba31417b1ec0e877d99a6b4042da4))
* make e2e work paths follow the OS so tests pass on Linux and macOS ([cdef797](https://github.com/202021042khj/tensei-plugin/commit/cdef797ac21bca4822a4a92724094fc74a8b3da2))

## 0.2.0 - 2026-12-09

- The dashboard can change the GitHub/GitLab token. The new token is checked first (who it belongs to, and that it can write to the sessions repository) and saved in `~/.tensei/tokens.json`, readable only by you like the key file; it is then used before environment variables and `gh`/`glab` logins. The dashboard and `tensei status` show only where the token comes from and its last 4 characters
- The dashboard can move this computer to another store (another repository, GitHub/GitLab or a folder). It keeps the computer name, makes a new key for an empty store (the old key is kept as `~/.tensei/key.unused-<time>`), leaves the old store untouched and queues every conversation on this computer for upload to the new store. It refuses while an upload is running, and a store that already uses a different key needs a connect code
- The dashboard can set the automatic backup interval of any computer, not only this one. For another computer it is stored (encrypted) in the store under that computer's folder and shown as pending until that computer applies it on its next run (background upload, session start, `tensei status`/`tensei config`); the computer list shows each computer's interval. Changing the interval on a computer (`tensei config --interval` or the dashboard) also records it in the store, and the newer of the two wins. A missing or unreadable settings file never stops uploads
- The dashboard can rename a computer, this one or another. In one commit it moves the computer's folder (session chunks and settings are moved as they are, not uploaded again: same Git blobs on GitHub, move actions on GitLab), rewrites its encrypted session list and the batons that name it, carries its deleted-session records over, and records the rename in a small encrypted file (`renamed.json.enc`) that `tensei rekey` carries over. Renaming this computer updates its settings at once (waiting for a running upload); another computer switches to the new name on its next run and never uploads under the old name again, even if it was uploading at that moment. A name that is in use (ignoring upper/lower case), belongs to a deleted computer, or is another computer's old name is refused; renaming a computer back to its previous name works, and joining with an old name on purpose (`tensei join --machine <old name>`) frees it
- Automatic backups no longer commit on every turn. The Stop hook only notes which sessions changed, and once the interval since the last automatic backup to the store has passed (default 60 minutes) it uploads every changed session of this computer in one commit. Set the interval with `tensei config --interval <minutes>` (0 turns automatic backup off, otherwise 15 to 1440) or in the dashboard (off, 30 minutes, 1 hour, 2 hours, 1 day). `tensei status` shows the interval and when the next automatic backup is due
- A new SessionEnd hook makes sure the last turns are not left behind when you exit, `/clear` or switch sessions. It keeps to the same interval: if the interval has passed it uploads right away, otherwise a small background process uploads the remaining changes when the interval is up, even after Claude Code is closed (if the computer is off by then, the next Claude Code start uploads them). Ending sessions repeatedly no longer adds commits: there is still at most one automatic commit per interval. `tensei status` and the dashboard show when the scheduled upload happens
- `tensei upload [session]` and an "Upload now" button in the dashboard upload right away, regardless of the interval. Commits to a store are limited to one per minute: another upload within the minute waits and goes into the same commit
- New slash commands. `/tensei` now opens the dashboard right away and only runs when you type it. Listing and resuming sessions from another computer moved to `/tensei:list [computer]`, and asking in plain words ("show sessions from my laptop") still works
- `/tensei:upload [title]` uploads the current conversation right away, regardless of the interval and respecting the baton, and answers with the same one-line notice as the automatic backup. It finds the current session through the session ID Claude Code passes to the command; on older Claude Code versions that do not pass it, it uploads the most recently changed conversation of the project folder and says so. The next turn does not repeat the notice
- An optional title (`/tensei:upload <title>`, `tensei upload <session> --title <title>`) names the session in session lists, and later backups keep it. `tensei upload` also accepts `--session <id>`. The MCP server has a new `tensei_upload_session` tool
- Session titles are easier to read. A session list title now comes from, in order: a title you set with tensei, the title you gave the session with Claude Code `/rename`, a title or summary Claude Code generated, the first prompt, and only then no title (shown as "(no title)", or "(제목 없음)" in Korean). Titles other than your own are worked out again at each backup, so a later `/rename` shows up after the next backup. `tensei_list_sessions` reports where each title came from (`titleSource`)
- The dashboard can rename a session this computer uploaded: "Rename" in the session details edits the title in place (up to 80 characters, Save or Cancel, Esc cancels). Saving an empty title removes your title and goes back to the automatic one. A rename only rewrites the encrypted session list, in one commit, and later backups and resuming on another computer keep it. Sessions uploaded by other computers can only be renamed there, so two computers never rewrite the same list
- Session lists uploaded by 0.1 keep working: their first-prompt titles are replaced by the new order at the next backup, and a title that differs from the first prompt is kept as one you set
- When GitHub or GitLab answers 403/429 with a rate limit, this computer pauses all uploads for the time the service asks for
- Large sessions upload in a background process, so the Stop hook returns right away instead of being cut off after 30 seconds. Progress is saved after every chunk, so an interrupted upload continues where it stopped. A session appears in the list only once it is completely uploaded. If the upload process dies (killed, crashed, computer asleep), the next turn notices and resumes it, and the "uploading" notice only appears while an upload is really running, once per upload. Errors go to `~/.tensei/logs/upload.log`
- One backup is one commit: GitHub uses the Git Data API (blobs, one tree, one commit), GitLab one Commits API call with several actions (split every 4 MB). Resuming a session and rekeying use the same batching
- Chunks are compressed with brotli before encryption. A 25 MB transcript full of screenshots shrinks to roughly 5 to 10 MB. Uncompressed chunks written by 0.1 and earlier 0.2 builds are still read, and a session switches to the new format the next time this computer uploads it
- Resuming a session from another computer says how old its latest backup is ("Last backup: 12 minutes ago", in Korean "마지막 백업: 12분 전") and suggests uploading on that computer first if you need its last turns
- After a backup that actually uploads something, the Stop hook shows a one-line notice with the repository name and message count. It never reports an upload before it has finished, other turns stay silent apart from one short note per session about when the next automatic backup happens, and the notice never includes the key or tokens
- Connecting another computer no longer puts the key on the command line. `tensei link` prints a single secret connect code, and `tensei join --machine <name>` reads it from a hidden prompt, stdin or `TENSEI_CONNECT`, so it stays out of shell history and process lists. `init --key` still works but warns
- `tensei join` accepts a connect code that the terminal wrapped onto several lines when it was copied
- The dashboard shows the join command and the connect code separately, and its join screen accepts the connect code (or an old `tensei init ... --key` line)
- New `tensei rekey` and a dashboard "Change key" action re-encrypt every computer's backups with a new key and print a new connect code. The switch happens in one step at the end, so a failure part-way leaves the old key and files working
- On GitHub and GitLab, rekey writes the re-encrypted files in one commit (GitLab: one per 4 MB) and waits when the service rate-limits it, instead of making one commit per file. Rate limits are reported as rate limits, not as a token permission problem
- Rekey empties the old location completely, including sync-conflict copies, chunks no index points to and leftover plaintext batons, and names any file it removed without moving or could not remove. Odd file names left by sync tools do not stop it, and it reads the whole Git tree, so stores with more than 1,000 sessions are covered
- With a GitLab project access token, `init` asks for the full `--repo <group>/<project>` instead of guessing a project under the bot user. The README recommends the Maintainer role, since Developers cannot push to the protected default branch by default
- A computer still holding the old key detects the change and uploads nothing, with a message to reconnect using the new connect code
- Batons are now encrypted like everything else. Plaintext batons written by 0.1 are still read and get encrypted the next time they are written
- While 0.1 and 0.2 computers share a store, 0.2 also writes a plaintext baton placeholder without a computer name. A 0.1 computer then sees the session as taken and warns instead of uploading over it, and a baton a 0.1 computer takes back is respected by 0.2
- Commit messages are always `tensei: sync`, so they no longer reveal computer names, session IDs or message counts
- Synced-folder stores are encrypted by default. `--no-encrypt` opts out with a warning; existing unencrypted folders keep working, and `tensei rekey` can encrypt them
- `TENSEI_GITHUB_TOKEN` / `TENSEI_GITLAB_TOKEN` take priority over other tokens, so you can use a token limited to the sessions repository. `tensei status` and the dashboard show where the token comes from, never the token
- "Open in terminal" passes the folder as data instead of building a shell command from it, closing a command injection on Windows through crafted folder names
- `tensei rekey` waits for a background upload on the same computer to finish before it starts, and an upload checks the key marker again right before it commits, so a rekey during a long upload no longer leaves new conversation data encrypted with the old key in the old location
- Sessions that a 0.2 computer has uploaded can only be resumed on 0.2 or later: the upload rewrites them in the compressed format and removes the old chunks, which 0.1 cannot read. Update every computer before resuming sessions across them
- Identical images (base64 screenshots repeated in a transcript) are not deduplicated yet; each chunk is compressed and encrypted on its own. Content-addressed dedup is a planned follow-up. Images are never stripped
- Update every computer to 0.2.0 before running `tensei rekey`. Until then, a 0.1 computer does not upload sessions whose baton a 0.2 computer holds; update it (or run `tensei take` on it) to continue there
- To update, run `claude plugin marketplace update tensei`, then `claude plugin update tensei@tensei` and restart Claude Code, then reinstall the CLI. Refreshing the marketplace alone does not change the installed plugin
- A computer with a key now reads only encrypted session lists and chunks. Before, someone who could write to the store without the key (a leaked token, a device syncing the folder) could replace a session list with a plaintext one and get a planted conversation resumed. Stores written by 0.1 keep working, because 0.1 also always encrypted when it had a key
- Joining with a connect code or `--key` refuses a folder that holds only plaintext records and no key marker, instead of silently dropping the key and writing everything unencrypted
- The resume command is built only from a safe folder path. If the folder path contains characters a shell would interpret (`"`, `` ` ``, `$`, `%`, `!` or control characters), the command leaves out `cd` and a note says to change to the folder yourself
- A malformed address such as `/%E0%A4%A` no longer crashes the dashboard server, and with it the MCP server that started it. Any error inside a request is answered with an error instead of reaching the process
- On Windows, looking up the `gh`/`glab` login token no longer runs a `gh.exe` or `glab.exe` placed in the current folder
- A GitLab host from a connect code or `--host` must be a plain host name. For a GitLab server other than gitlab.com, only `TENSEI_GITLAB_TOKEN` (or `GITLAB_TOKEN` when `GITLAB_HOST` names that server) is sent, never the `glab` login. `tensei join` asks you to confirm such a host (or `--host <host>` when not in a terminal), and the dashboard warns about it before you connect
- On synced-folder stores, an upload checks the key marker before writing each file, and if another computer changed the key meanwhile it removes what it already wrote to the old location
- `/tensei:upload` with a session ID that has no transcript on this computer now reports an error instead of uploading (and renaming) the most recent conversation of the project folder. That fallback is only used when no session ID was passed
- `tensei upload <session> --title <title>` on an unchanged conversation now says the title was saved, instead of "already uploaded"
- New `tensei delete session <id | id prefix | title prefix> [--machine <name>] [--yes]` removes one session from the store, for any computer: all of its chunks (including interrupted and 0.1-format ones), its session list entry and title, and its baton (encrypted file and 0.1 placeholder), in one commit (synced folders: one operation). A query that matches several sessions is refused and lists them. A baton held by another computer that is still using the session is left alone
- New `tensei delete machine <name> [--yes]` removes a computer's whole folder and every baton it holds in one commit. Unknown names are refused, and deleting this computer itself is allowed with a clear warning. Both commands show what will be deleted and ask for confirmation unless `--yes` is given (outside a terminal `--yes` is required)
- The dashboard can delete a session (session details) and a computer (next to each computer in the list). The confirmation dialog asks you to type the session title (or the first 8 characters of its ID) or the computer name, and the new `POST /api/delete-session` and `POST /api/delete-machine` routes require the dashboard token, strictly checked names and an explicit `confirm` value. Deletion is not offered as an MCP tool
- Deleting never touches Claude Code transcripts in `~/.claude/projects` on any computer; only the backups in the store are removed. On GitHub and GitLab the deleted files stay (encrypted) in Git history, which tensei does not rewrite; recreate the repository to drop the history, and run `tensei rekey` if the key may have leaked
- Deleted sessions and computers do not come back by themselves. They are recorded in a small encrypted tombstone file (`deleted.json.enc`, no plaintext computer names or session IDs) that `tensei rekey` carries over. Automatic backup skips a deleted session and says once "This session was deleted from the store elsewhere, so it is no longer backed up automatically — to upload it again, use /tensei:upload"; uploading it on purpose (`/tensei:upload`, `tensei upload <id>`, "Upload now") uploads it from scratch and clears the tombstone
- A deleted computer notices at its next backup, uploads, resumes and takes nothing, and says "This PC's backups were deleted from the store — to use it again, reconnect with tensei join --machine <name> …". `tensei status` and the dashboard show it. Joining again with the same name clears the tombstone; sessions that keep being used (or are uploaded with `/tensei:upload`) are then uploaded again from scratch
- Deleting while an upload is running cannot leave a half-restored session: deleting this computer's data waits for its background upload, and an upload re-checks the session list and tombstone right before it commits (on GitHub also before every retry) and starts over if another computer deleted something meanwhile, removing chunks it had already written to a deleted session
- A computer that is deleted while it is uploading or resuming stops at its next write (on synced folders before each file, on GitLab before each intermediate commit), writes no session list, and removes in one commit whatever it had already written under its folder (and batons it wrote for those sessions), so it does not reappear in the computer list. Resuming then reports the deleted-computer message instead of a generic "store changed" error
- Batons are now written only after the upload has checked that the session list and tombstone are unchanged, so an upload racing a delete on a synced folder or GitLab no longer leaves a baton for a deleted session or computer; such a leftover baton held by this computer is also removed when it learns about the deletion
- Fixed a flaky upload test that exposed a real race: when one chunk upload failed, the upload gave up without waiting for the other chunks still in flight, so they could land after the process had recorded its progress and the next run uploaded them again. The upload now waits for in-flight chunks before reporting the failure
- The dashboard falls back to a free port when the default port is reserved by Windows (EACCES), not only when it is in use
- On Windows computers whose system PATH does not include System32, opening the dashboard (`/tensei`, `tensei ui`) or "Open in terminal" no longer crashes with "spawn cmd ENOENT": `cmd.exe` is started by its full path (`ComSpec`), and a browser that cannot be started only prints a message instead of stopping the dashboard
- The dashboard is available in English and Korean. It follows the browser language (Korean when Korean comes first, English otherwise), and an EN / 한국어 switch in the top bar changes it and remembers the choice in that browser. Dates, relative times ("12 minutes ago" / "12분 전") and numbers use the chosen language. The page renders only after the language is known, so the static HTML never flashes the wrong language
- Local dashboard API errors now carry a stable machine-readable `code` (plus `params` for the values in the message) next to the `error` text (in the plugin's message language, see below), and restore results carry `noteCode` / `cwdNoteCode`, so the dashboard shows them in the chosen language and falls back to the server text for unknown codes
- The dashboard top bar shows the same 転生 TENSEI wordmark as the website (same fonts, weight, letter spacing and colors, at the website's phone size), with "Dashboard" as a smaller label after it on wider screens. The site and the dashboard now share one wordmark component, and the bundled dashboard serves its fonts locally (font/woff2, allowed by the page's CSP), so no fonts are fetched from the internet
- Reloading the dashboard keeps it working. The page itself (static HTML, no secrets) is now served without a token; the dashboard moves the token from `?t=` into the tab's sessionStorage (cleared when the tab closes) and still sends it as `X-Tensei-Token` on every API call. Cookies are deliberately not used, since other pages on 127.0.0.1 count as the same site. Without a token, or with one from an earlier run, the dashboard shows a full page in its own design and language explaining how to reopen it (`/tensei` in Claude Code or `tensei ui` in a terminal) instead of the bare "터미널에 표시된 주소로 여세요" text; the fallback page (ui/index.html) does the same
- The dashboard top bar shows the GitHub or GitLab account (profile picture and login, linking to the profile) from a new token-protected `GET /api/account` route. The server asks `GET /user` on the configured forge only (works with fine-grained tokens), keeps the answer for 10 minutes, never fails the dashboard, and falls back to the repository owner (1 minute). Only the login, name, profile URL and an https picture URL from an allowed origin are passed on. The browser loads the picture directly, and the page's CSP `img-src` allows only that origin (avatars.githubusercontent.com for GitHub; the GitLab host plus secure.gravatar.com / www.gravatar.com for GitLab); with `Referrer-Policy: no-referrer` the forge sees a plain image request. Folder stores show a folder icon and make no request
- Dashboard polish: the session and computer lists show skeleton rows with the same heights while they load (no jump when the data arrives; no pulsing with reduced motion), and the first load draws the layout as soon as the local status is known instead of waiting for the store. Selecting a session no longer flashes a red horizontal line or shifts its text by 2px (the red marker is now a separate bar, not a border whose color was animating). Buttons, `[role=button]`, `summary`, selects and checkbox labels show the hand cursor again (Tailwind v4 dropped it), disabled ones keep not-allowed. Refresh and delete are regular dashboard buttons with icons (Refresh as a ghost button with a spinning icon, delete session as a small secondary button that turns red on hover, delete computer as a square trash-icon button). Hidden top-bar chips stay hidden on phones, and the three columns narrow below 1280px so session titles stay readable at 800px
- Hook notices, the background upload log, `tensei` command output and errors, and MCP tool messages now follow the language you use in Claude Code: Korean or English, and English when the language cannot be told or is not supported. In order: `tensei config --lang ko|en|auto` (default `auto`, also readable and settable through the dashboard API `GET/POST /api/config`), Claude Code's `language` setting (managed, project local, project, then user settings; an unsupported language such as Japanese means English), the language of your last few typed prompts in the current session (only the end of the transcript is read; tool results, slash commands, code blocks and paths are ignored; mostly Hangul means Korean), then for commands run outside a session the OS/terminal locale (`LC_ALL`, `LC_MESSAGES`, `LANG`, then the system locale). `TENSEI_LANG=ko|en` overrides everything. `tensei config` and `tensei status` show the language and why it was chosen. Exit codes, JSON keys and error codes are unchanged
- All of these messages live in one catalog per language (`lib/messages/en.mjs`, `lib/messages/ko.mjs`); a message missing in one language falls back to English. Errors keep a message key, so a background upload error is shown in the language of the turn that reports it
- The MCP tool descriptions are now in English, and `/tensei` and `/tensei:upload` answer in the user's language instead of always in Korean
- Computer names and session IDs named `__proto__`, `constructor` or `prototype` are refused everywhere (setup, join, CLI, dashboard), and entries with those names in a store's tombstone or session list are ignored. Before, a tampered `deleted.json` in an unencrypted synced folder could set properties on every object in the tensei process, and through inherited environment variables reach the programs it starts
- The dashboard page is only served at `/` and `/dashboard`, with its security headers (CSP, no framing, no caching). Other spellings such as `/index.html` now get the 404 page instead of a copy without those headers; only build files under `/_next/` are served as static assets
- `tensei take` (and the dashboard and MCP take) refuses a session that no computer in the store has, for example one that was just deleted, instead of writing a new baton for it (error code `SESSION_NOWHERE`)
- A session without a title is shown as "(no title)" in English and "(제목 없음)" in Korean in `tensei list`, `tensei delete` and `tensei_list_sessions`, and in the dashboard's language there. The store keeps the same marker as before
- `tensei list` and the `tensei delete session` candidates show times in this computer's local time, like the hook notices and the dashboard, instead of UTC without a zone
- More errors carry a code for the dashboard: `HTTP_ERROR` (with the HTTP status), `GITHUB_EMPTY`, `GITHUB_TRUNCATED` and `INTERNAL`, so they are shown in the dashboard's language
- `tensei` usage text now lists `tensei join --machine <name> [--store <folder>] [--host <GitLab host>]`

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
