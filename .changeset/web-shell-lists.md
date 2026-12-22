---
"cc-analyzer": patch
---

Web UI: navigation, search and list fixes.

- Search and the project filter now work on the URL `serve` opens; before, typed text was swallowed until you clicked a nav link.
- Back undoes a tab change and returns to where you were on the page, including in a list you had extended with "Show more".
- Error messages say what went wrong and what to do (for example that the `claude` CLI is missing) instead of "404 /api/…". A link to an unknown session or project offers a way out.
- "Open session by ID or path" accepts a path.
- Search shows how many sessions matched, says when only the first 100 are listed, and tells same-named projects in different Claude directories apart.
- Project, session and file names come first in every table and stay visible on a phone while the numbers scroll. Long names wrap instead of being cut or widening the page.
- The theme control is no longer clipped on tablets, selected buttons have enough contrast in the light theme, and small controls are larger.
- Name columns sort A to Z on the first click, findings are labelled "Warning" or "Note", and empty sections no longer blame a filter you did not set.
- `serve` lists the directories it searched when it finds no sessions.
