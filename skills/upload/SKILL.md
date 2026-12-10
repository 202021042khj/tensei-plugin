---
name: upload
description: Upload the current Claude Code conversation to the user's tensei store right now, without waiting for the automatic backup interval, optionally with a title. Use only when the user explicitly asks to upload or back up this conversation now ("지금 대화 올려줘", "이 세션 지금 백업해줘", "upload this session now").
argument-hint: "[title]"
allowed-tools: mcp__plugin_tensei_tensei__tensei_upload_session
---

Call the `tensei_upload_session` tool now with:

- `sessionId`: `${CLAUDE_SESSION_ID}`
- `title`: the text between the markers below, trimmed. If it is empty, leave `title` out. If this skill was not started by the user typing `/tensei:upload`, use a title only if the user asked for one in their message.

<title>$ARGUMENTS</title>

Do not do anything before the call: no listing, no questions, no explanation. The upload can take a while for a long conversation; wait for it.

Then reply with the `message` field of the result on one line, and nothing more. The tool already writes it in the user's language; if it is in a different language from the one the user writes to you in, translate it faithfully (keep names, numbers, paths and commands as they are), otherwise repeat it exactly. If the tool returned an error, reply with one line in the user's language: `tensei: could not upload — <the error message>` (Korean: `tensei: 올리지 못했습니다 — <the error message>`).

Never show the encryption key, a connect code or a token, and never run `tensei` commands yourself for this.
