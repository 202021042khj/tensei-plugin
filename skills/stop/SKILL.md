---
name: stop
description: Stop the tensei dashboard this Claude Code session opened and free its local port.
disable-model-invocation: true
allowed-tools: mcp__plugin_tensei_tensei__tensei_stop_dashboard
---

Call the `tensei_stop_dashboard` tool now, with no arguments. Do nothing else before it.

Then reply with exactly one short line in the language the user writes to you in (English if you cannot tell), and nothing more:

- If `stopped` is true: `Stopped the tensei dashboard.` (Korean: `tensei 대시보드를 껐습니다.`)
- If `stopped` is false: pass on the tool's `note` in that language.
- If the tool failed: `Could not stop the tensei dashboard: <the error message>` (Korean: `tensei 대시보드를 끄지 못했습니다: <the error message>`)
