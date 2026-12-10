---
name: tensei
description: Open the tensei dashboard in the browser (store setup, connecting another computer, backup interval, browsing and resuming sessions).
disable-model-invocation: true
allowed-tools: mcp__plugin_tensei_tensei__tensei_open_dashboard
---

Call the `tensei_open_dashboard` tool now, with no arguments. Do nothing else before it: no listing, no questions, no explanation.

Then reply with exactly one short line in the language the user writes to you in (English if you cannot tell), and nothing more:

- If it succeeded: `Opened the tensei dashboard in your browser.` (Korean: `tensei 대시보드를 브라우저에 열었습니다.`)
- If it failed: `Could not open the tensei dashboard: <the error message>` (Korean: `tensei 대시보드를 열지 못했습니다: <the error message>`) and, on a second line, `You can also open it from a terminal with \`tensei ui\`.` (Korean: `터미널에서 \`tensei ui\` 로도 열 수 있습니다.`)

Never show or repeat the dashboard URL: it contains an access token.
