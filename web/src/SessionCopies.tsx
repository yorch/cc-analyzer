import type { SessionWithProject } from "./api.ts";
import { relTime, usd } from "./format.ts";
import { link } from "./router.ts";

/** Sessions that share an id, told apart by the only thing that always differs:
 *  the file. Each opens exactly that copy. */
export function SessionCopies({ rows }: { rows: SessionWithProject[] }) {
  return (
    <ul className="session-copies">
      {rows.map((s) => (
        <li key={s.path}>
          <a href={link.sessionRow(s)}>
            <code>{s.path}</code>
          </a>{" "}
          <span className="muted">
            {usd(s.cost)} · {s.turns} turns · {relTime(s.mtimeMs)}
          </span>
        </li>
      ))}
    </ul>
  );
}
