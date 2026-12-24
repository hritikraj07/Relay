import { NavLink } from "react-router-dom";
import { Moon, Sun } from "lucide-react";
import { useApp } from "@/context/AppContext";

export function Navbar() {
  const { resolvedTheme, toggleTheme } = useApp();

  return (
    <header className="bg-[var(--background)]">
      <div className="mx-auto flex h-14 max-w-5xl items-center justify-between px-4 sm:px-6">
        <NavLink
          to="/"
          className="inline-flex min-h-10 items-center gap-2 text-sm font-semibold tracking-tight text-[var(--foreground)] no-underline"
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
          <span>RelayHome</span>
        </NavLink>

        <button
          type="button"
          onClick={toggleTheme}
          aria-label={
            resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"
          }
          title={resolvedTheme === "dark" ? "Switch to light mode" : "Switch to dark mode"}
          className="inline-flex size-10 sm:size-9 items-center justify-center rounded-[var(--radius-sm)] border border-[var(--border)] bg-[var(--background)] text-[var(--foreground)] transition-colors hover:bg-[var(--surface)]"
        >
          {resolvedTheme === "dark" ? (
            <Sun className="size-4" aria-hidden="true" />
          ) : (
            <Moon className="size-4" aria-hidden="true" />
          )}
        </button>
      </div>
    </header>
  );
}
