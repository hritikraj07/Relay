import { NavLink } from "react-router-dom";
import { Download, FolderOpen, Home, Moon, Settings, Sun } from "lucide-react";
import { useApp } from "@/context/AppContext";
import { cn } from "@/lib/utils";

const NAV_ITEMS = [
  { to: "/", label: "Home", icon: Home },
  { to: "/downloads", label: "Downloads", icon: Download },
  { to: "/library", label: "Library", icon: FolderOpen },
  { to: "/settings", label: "Settings", icon: Settings },
] as const;

export function Navbar() {
  const { resolvedTheme, toggleTheme, activeJobsCount } = useApp();

  return (
    <>
      <header className="border-b border-[var(--border)] bg-[var(--background)]">
        <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 sm:px-6">
          <div className="flex items-center gap-6">
            <NavLink
              to="/"
              className="flex min-h-11 items-center gap-2 text-sm font-semibold tracking-tight text-[var(--foreground)] no-underline"
            >
              <svg
                width="20"
                height="20"
                viewBox="0 0 20 20"
                fill="none"
                aria-hidden="true"
                className="shrink-0 text-[var(--foreground)]"
              >
                <rect
                  x="2"
                  y="2"
                  width="16"
                  height="16"
                  rx="3"
                  stroke="currentColor"
                  strokeWidth="1.5"
                />
                <path
                  d="M10 6V12.5M10 12.5L7 9.5M10 12.5L13 9.5M6.5 14.5H13.5"
                  stroke="currentColor"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
              <span>Relay</span>
            </NavLink>

            <nav aria-label="Primary navigation" className="hidden md:flex items-center gap-1">
              {NAV_ITEMS.map(({ to, label }) => (
                <NavLink
                  key={to}
                  to={to}
                  end={to === "/"}
                  className={({ isActive }) =>
                    cn(
                      "inline-flex min-h-10 items-center gap-1.5 rounded-[var(--radius-sm)] px-3 py-1.5 text-sm transition-colors no-underline",
                      isActive
                        ? "bg-[var(--surface)] font-medium text-[var(--foreground)] underline decoration-[var(--accent)] decoration-2 underline-offset-8"
                        : "text-[var(--muted-foreground)] hover:bg-[var(--surface)] hover:text-[var(--foreground)]"
                    )
                  }
                >
                  <span>{label}</span>
                  {to === "/downloads" && activeJobsCount > 0 ? (
                    <span
                      aria-label={`${activeJobsCount} active`}
                      className="rounded-full bg-[var(--primary)] px-1.5 py-0.5 text-xs font-medium leading-none text-[var(--primary-foreground)] tabular-nums"
                    >
                      {activeJobsCount}
                    </span>
                  ) : null}
                </NavLink>
              ))}
            </nav>
          </div>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={
              resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"
            }
            title={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
            className="inline-flex size-11 sm:size-9 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] hover:bg-[var(--surface)]"
          >
            {resolvedTheme === "dark" ? (
              <Sun className="size-4" aria-hidden="true" />
            ) : (
              <Moon className="size-4" aria-hidden="true" />
            )}
          </button>
        </div>
      </header>

      {/* Mobile bottom navigation bar with safe-area padding */}
      <nav
        aria-label="Mobile navigation"
        className="fixed inset-x-0 bottom-0 z-40 border-t border-[var(--border)] bg-[var(--background)] pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        <div className="grid grid-cols-4">
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => (
            <NavLink
              key={to}
              to={to}
              end={to === "/"}
              className={({ isActive }) =>
                cn(
                  "relative flex min-h-14 flex-col items-center justify-center gap-1 px-1 py-1.5 text-xs no-underline transition-colors",
                  isActive
                    ? "font-semibold text-[var(--foreground)]"
                    : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
                )
              }
            >
              {({ isActive }) => (
                <>
                  <span
                    aria-hidden="true"
                    className={cn(
                      "absolute top-0 h-0.5 w-8 rounded-b-full transition-colors",
                      isActive ? "bg-[var(--accent)]" : "bg-transparent"
                    )}
                  />
                  <div className="relative">
                    <Icon className="size-4" aria-hidden="true" />
                    {to === "/downloads" && activeJobsCount > 0 ? (
                      <span className="absolute -right-2 -top-1 flex size-4 items-center justify-center rounded-full bg-[var(--primary)] text-xs font-semibold leading-none text-[var(--primary-foreground)] tabular-nums">
                        {activeJobsCount}
                      </span>
                    ) : null}
                  </div>
                  <span>{label}</span>
                </>
              )}
            </NavLink>
          ))}
        </div>
      </nav>
    </>
  );
}
