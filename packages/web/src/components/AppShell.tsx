import * as stylex from "@stylexjs/stylex";
import { Link, Outlet, useRouterState } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { styles } from "../ui.ts";
import { DESKTOP_MEDIA_QUERY, useMediaQuery } from "../useMediaQuery.ts";

const navLinkClass = stylex.props(styles.navLink).className;
const navClass = [stylex.props(styles.nav).className, "app-nav"].filter(Boolean).join(" ");
const navId = "app-primary-nav";

export function AppShell() {
  const isDesktop = useMediaQuery(DESKTOP_MEDIA_QUERY);
  const pathname = useRouterState({ select: (state) => state.location.pathname });
  const [menuOpen, setMenuOpen] = useState(false);
  const headerRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    setMenuOpen(false);
  }, [pathname]);

  useEffect(() => {
    if (isDesktop) setMenuOpen(false);
  }, [isDesktop]);

  useEffect(() => {
    if (isDesktop || !menuOpen) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenuOpen(false);
        toggleRef.current?.focus();
      }
    };
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (
        target instanceof Node &&
        headerRef.current !== null &&
        !headerRef.current.contains(target)
      ) {
        setMenuOpen(false);
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    document.addEventListener("pointerdown", handlePointerDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [isDesktop, menuOpen]);

  const closeMenu = () => {
    setMenuOpen(false);
  };

  return (
    <div {...stylex.props(styles.app)}>
      <a href="#main-content" {...stylex.props(styles.skipLink)}>
        Skip to main content
      </a>
      <header ref={headerRef} {...stylex.props(styles.header)}>
        <div {...stylex.props(styles.headerInner)}>
          <Link to="/" {...stylex.props(styles.brand)}>
            <span aria-hidden="true" {...stylex.props(styles.brandMark)}>
              D
            </span>
            <span>Deployer</span>
          </Link>
          {!isDesktop && (
            <button
              ref={toggleRef}
              type="button"
              aria-expanded={menuOpen}
              aria-controls={navId}
              aria-label={menuOpen ? "Close navigation menu" : "Open navigation menu"}
              onClick={() => setMenuOpen((open) => !open)}
              {...stylex.props(styles.menuToggle, menuOpen && styles.menuToggleOpen)}
            >
              <svg
                aria-hidden="true"
                focusable="false"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth={2}
                strokeLinecap="round"
                strokeLinejoin="round"
                {...stylex.props(styles.menuIcon)}
              >
                {menuOpen ? (
                  <>
                    <path d="M6 6l12 12" />
                    <path d="M18 6L6 18" />
                  </>
                ) : (
                  <>
                    <path d="M4 7h16" />
                    <path d="M4 12h16" />
                    <path d="M4 17h16" />
                  </>
                )}
              </svg>
            </button>
          )}
          <nav
            id={navId}
            className={navClass}
            aria-label="Primary"
            hidden={!isDesktop && !menuOpen}
          >
            <ul {...stylex.props(styles.navList)}>
              <li>
                <Link
                  to="/"
                  className={navLinkClass}
                  activeOptions={{ exact: true }}
                  onClick={closeMenu}
                >
                  Overview
                </Link>
              </li>
              <li>
                <Link
                  to="/deploys"
                  className={navLinkClass}
                  activeOptions={{ exact: false }}
                  onClick={closeMenu}
                >
                  Deploys
                </Link>
              </li>
              <li>
                <Link
                  to="/services"
                  className={navLinkClass}
                  activeOptions={{ exact: true }}
                  onClick={closeMenu}
                >
                  Services
                </Link>
              </li>
              <li>
                <Link
                  to="/storage"
                  className={navLinkClass}
                  activeOptions={{ exact: true }}
                  onClick={closeMenu}
                >
                  Storage
                </Link>
              </li>
              <li>
                <Link
                  to="/secrets"
                  className={navLinkClass}
                  activeOptions={{ exact: true }}
                  onClick={closeMenu}
                >
                  Secrets
                </Link>
              </li>
              <li>
                <Link
                  to="/backups"
                  className={navLinkClass}
                  activeOptions={{ exact: true }}
                  onClick={closeMenu}
                >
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
