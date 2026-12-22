---
"cc-analyzer": minor
---

Web session page, charts and exports:

- An "Analyze with Claude Code" result now survives switching tabs, and a run can be stopped and its result copied.
- One **Export** button in the header of the dashboard, project and session pages replaces the export forms. It says plainly when an export includes your prompts and paths, and shows the matching CLI command.
- Burn, model mix, concurrency and monthly spend charts (web, and burn in the terminal) count periods without sessions as zero, so averages are per calendar day and gaps are visible. Weeks with nothing to measure show as a gap in the error-rate and subagent-share lines.
- Very long sessions open quickly: chart marks, data tables and the calls of an expanded turn no longer all render at once.
- Chart labels stay readable on a phone, the session timeline numbers its turns, and Escape closes a chart tooltip.
- Jumping to a turn moves keyboard focus to it, and a session whose main transcript was deleted explains why it has a cost but no turns.
