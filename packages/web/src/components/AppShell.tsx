import * as stylex from "@stylexjs/stylex";
import { Link, Outlet } from "@tanstack/react-router";
import { styles } from "../ui.ts";

const navLinkClass = stylex.props(styles.navLink).className;

export function AppShell() {
  return (
    <div {...stylex.props(styles.app)}>
      <a href="#main-content" {...stylex.props(styles.skipLink)}>
        Skip to main content
      </a>
      <header {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerInner)}>
          <Link to="/" {...stylex.props(styles.brand)}>
            <span aria-hidden="true" {...stylex.props(styles.brandMark)}>
              D
            </span>
            <span>Deployer</span>
          </Link>
          <nav className="app-nav" aria-label="Primary">
            <ul {...stylex.props(styles.navList)}>
              <li>
                <Link to="/" className={navLinkClass} activeOptions={{ exact: true }}>
                  Overview
                </Link>
              </li>
              <li>
                <Link to="/deploys" className={navLinkClass} activeOptions={{ exact: false }}>
                  Deploys
                </Link>
              </li>
              <li>
                <Link to="/services" className={navLinkClass} activeOptions={{ exact: true }}>
                  Services
                </Link>
              </li>
              <li>
                <Link to="/secrets" className={navLinkClass} activeOptions={{ exact: true }}>
                  Secrets
                </Link>
              </li>
              <li>
                <Link to="/backups" className={navLinkClass} activeOptions={{ exact: true }}>
                  Backups
                </Link>
              </li>
            </ul>
          </nav>
        </div>
      </header>
      <main id="main-content" tabIndex={-1} {...stylex.props(styles.main)}>
        <Outlet />
      </main>
    </div>
  );
}
