import {
  Component,
  type ErrorInfo,
  type MouseEvent,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { LiveRegion } from "./announce.tsx";
import { IndexFreshness, IndexNotice } from "./IndexNotice.tsx";
import { checkLive, useLiveState } from "./live-store.ts";
import { pageTitle } from "./page-title.ts";
import { link, useHashRoute } from "./router.ts";
import { ThemeToggle } from "./ThemeToggle.tsx";
import { trackView } from "./telemetry.ts";
import { Dashboard } from "./views/Dashboard.tsx";
import { Insights, InsightsProject } from "./views/Insights.tsx";
import { Project } from "./views/Project.tsx";
import { Projects } from "./views/Projects.tsx";
import { Session } from "./views/Session.tsx";
import { Sessions } from "./views/Sessions.tsx";
import { Tools } from "./views/Tools.tsx";
import { Trends } from "./views/Trends.tsx";

const ROUTE_TITLES: Record<string, string> = {
  dashboard: "Dashboard",
  insights: "Insights",
  insightsProject: "Project insights",
  trends: "Trends",
  tools: "Tools",
  projects: "Projects",
  sessions: "Sessions",
  project: "Project",
  session: "Session",
  notFound: "Not found",
};

/** Catches a render-time throw in any view so one bad payload shows a message
 *  and a way out instead of a blank page. Reset by remounting on route change. */
class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("cc-analyzer view crashed", error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="notice error-notice" role="alert">
        <h1>Something went wrong rendering this view.</h1>
        <span>{this.state.error.message}</span>
        <a href={link.dashboard()}>Back to dashboard</a>
      </div>
    );
  }
}

function NotFound({ path }: { path: string }) {
  return (
    <>
      <header className="top">
        <h1>Page not found</h1>
      </header>
      <div className="notice empty-notice" role="status">
        <strong>Nothing lives at {path}.</strong> <a href={link.dashboard()}>Back to dashboard</a>
      </div>
    </>
  );
}

export function App() {
  const route = useHashRoute();
  const routeKey = "id" in route ? `${route.name}:${route.id}` : route.name;
  const firstRoute = useRef(true);
  // The skip link targets the in-page main landmark. Handle it here so the hash
  // never changes (a hash change would re-parse as a route).
  const skipToMain = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    const main = document.getElementById("main-content");
    main?.focus({ preventScroll: true });
    main?.scrollIntoView?.({ block: "start" });
  };
  // The plain route name until the view says what it shows (`usePageTitle`,
  // whose effect runs after this one).
  // biome-ignore lint/correctness/useExhaustiveDependencies: routeKey (name + id) is the navigation trigger
  useLayoutEffect(() => {
    document.title = pageTitle(ROUTE_TITLES[route.name]);
  }, [route.name, routeKey]);
  // After the first paint, move focus to the main landmark so keyboard and
  // screen-reader users land on the new view rather than on the link they just
  // activated. The scroll position is the router's: the top for a new page, the
  // old spot for Back and Forward.
  // biome-ignore lint/correctness/useExhaustiveDependencies: routeKey (name + id) is the navigation trigger
  useEffect(() => {
    if (firstRoute.current) {
      firstRoute.current = false;
      return;
    }
    document.getElementById("main-content")?.focus({ preventScroll: true });
  }, [route.name, routeKey]);
  const indexStatus = useLiveState().status;
  const [noticeHidden, setNoticeHidden] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: every navigation asks whether the index moved
  useEffect(() => {
    void checkLive("navigation");
  }, [routeKey]);
  // Report a sanitized pageview whenever the route changes. Depending on the
  // complete route counts navigation between two records of the same type, but
  // only the route name is passed through so ids are never sent.
  // biome-ignore lint/correctness/useExhaustiveDependencies: routeKey (name + id) is the navigation trigger; only route.name is sent
  useEffect(() => {
    trackView(route.name);
  }, [routeKey]);
  const onInsights = route.name === "insights" || route.name === "insightsProject";
  const onProjects = route.name === "projects" || route.name === "project";
  return (
    <div className="wrap">
      {/* biome-ignore lint/a11y/useValidAnchor: a real in-page link (keeps its href for no-JS and copy-link); onClick only suppresses the hash change */}
      <a className="skip-link" href="#main-content" onClick={skipToMain}>
        Skip to Main Content
      </a>
      <header className="masthead">
        <a className="brand" href={link.dashboard()}>
          <span className="brand-mark">cc</span>
          <span className="brand-name">analyzer</span>
          <span className="sr-only">home</span>
        </a>
        <nav className="masthead-nav">
          <a
            className={route.name === "dashboard" ? "active" : ""}
            href={link.dashboard()}
            aria-current={route.name === "dashboard" ? "page" : undefined}
          >
            Dashboard
          </a>
          <a
            className={onProjects ? "active" : ""}
            href={link.projects()}
            aria-current={onProjects ? "page" : undefined}
          >
            Projects
          </a>
          <a
            className={route.name === "sessions" ? "active" : ""}
            href={link.sessions()}
            aria-current={route.name === "sessions" ? "page" : undefined}
          >
            Sessions
          </a>
          <a
            className={onInsights ? "active" : ""}
            href={link.insights()}
            aria-current={onInsights ? "page" : undefined}
          >
            Insights
          </a>
          <a
            className={route.name === "trends" ? "active" : ""}
            href={link.trends()}
            aria-current={route.name === "trends" ? "page" : undefined}
          >
            Trends
          </a>
          <a
            className={route.name === "tools" ? "active" : ""}
            href={link.tools()}
            aria-current={route.name === "tools" ? "page" : undefined}
          >
            Tools
          </a>
        </nav>
        <span className="masthead-tag">Claude Code · Session Ledger</span>
        <span className="masthead-rule" aria-hidden="true" />
        <ThemeToggle />
        <span className="masthead-blink" aria-hidden="true" />
      </header>
      <LiveRegion />
      {!noticeHidden && <IndexNotice status={indexStatus} onHide={() => setNoticeHidden(true)} />}
      <main id="main-content" tabIndex={-1}>
        <ErrorBoundary key={routeKey}>
          {route.name === "dashboard" && <Dashboard />}
          {route.name === "insights" && <Insights />}
          {route.name === "insightsProject" && <InsightsProject key={route.id} id={route.id} />}
          {route.name === "trends" && <Trends />}
          {route.name === "tools" && <Tools />}
          {route.name === "projects" && <Projects />}
          {route.name === "sessions" && <Sessions />}
          {route.name === "project" && <Project key={route.id} id={route.id} />}
          {route.name === "session" && <Session key={route.id} id={route.id} />}
          {route.name === "notFound" && <NotFound path={route.path} />}
        </ErrorBoundary>
      </main>
      <footer className="site-footer">
        <div className="site-footer-copy">
          <span className="site-footer-label">cc-analyzer · open source</span>
          <p>Claude Code sessions are read on the computer that runs cc-analyzer and stay there.</p>
          <IndexFreshness status={indexStatus} />
        </div>
        <nav aria-label="Project links">
          <a href="https://github.com/yorch/cc-analyzer" target="_blank" rel="noreferrer">
            GitHub <span aria-hidden="true">↗</span>
          </a>
          <a href="https://cc-analyzer.brnby.com/" target="_blank" rel="noreferrer">
            Website <span aria-hidden="true">↗</span>
          </a>
        </nav>
      </footer>
    </div>
  );
}
