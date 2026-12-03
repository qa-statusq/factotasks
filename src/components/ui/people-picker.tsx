"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cn } from "@/lib/cn";
import { anchorRect } from "@/lib/viewport";
import { controlClass } from "@/components/ui/field";
import { Avatar } from "@/components/ui/avatar";
import { IconCheck, IconChevronDown, IconSearch, IconX } from "@/components/ui/icons";
import { DEPARTMENT_META } from "@/lib/domain";
import { useOnChange } from "@/lib/use-on-change";
import type { UserBrief } from "@/lib/types";

interface MenuPos {
  left: number;
  top: number;
  width: number;
  up: boolean;
  /** Viewport size in CSS px (as anchorRect measures it), never raw innerWidth/innerHeight. */
  vw: number;
  vh: number;
  /** The list's height: up to 320px, less when the on-screen keyboard leaves less room. */
  maxH: number;
}

/**
 * Multi-select of teammates with search, keyboard navigation and avatar chips.
 * The menu is portaled and viewport-positioned (like Dropdown) so it is never
 * clipped by a scrolling sheet. Deactivated people are hidden unless already
 * selected (so an old task can still show them).
 */
export function PeoplePicker({
  users,
  value,
  onChange,
  placeholder = "Assign teammates…",
  max = 10,
  className,
  single,
  id,
}: {
  users: UserBrief[];
  value: string[];
  onChange: (ids: string[]) => void;
  placeholder?: string;
  max?: number;
  className?: string;
  /** Pick exactly one person (closes on select). */
  single?: boolean;
  /** Set by `Field`, so its label names this control. */
  id?: string;
}) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [pos, setPos] = useState<MenuPos | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const byId = useMemo(() => new Map(users.map((u) => [u.id, u])), [users]);
  const selected = value.map((id) => byId.get(id)).filter(Boolean) as UserBrief[];
  const query = q.trim().toLowerCase();
  const options = useMemo(() => {
    const pool = users.filter((u) => u.is_active || value.includes(u.id));
    const list = query
      ? pool.filter((u) => `${u.name} ${u.email || ""} ${DEPARTMENT_META[u.department]?.label ?? ""}`.toLowerCase().includes(query))
      : pool;
    // Selected first, then by department, then name.
    return [...list].sort((a, b) => {
      const sa = value.includes(a.id) ? 0 : 1;
      const sb = value.includes(b.id) ? 0 : 1;
      if (sa !== sb) return sa - sb;
      if (a.department !== b.department) return a.department.localeCompare(b.department);
      return a.name.localeCompare(b.name);
    });
  }, [users, value, query]);

  const toggle = (id: string) => {
    if (single) {
      onChange(value.includes(id) ? [] : [id]);
      setOpen(false);
      btnRef.current?.focus();
      return;
    }
    if (value.includes(id)) onChange(value.filter((v) => v !== id));
    else if (value.length < max) onChange([...value, id]);
  };

  // Opening starts with an empty search and the first option highlighted —
  // reset during render so that is what paints (no effect round-trip).
  useOnChange(open, () => {
    if (open) {
      setQ("");
      setActive(0);
    }
  });

  useEffect(() => {
    if (!open) return;
    const place = () => {
      const anchor = boxRef.current ?? btnRef.current;
      const b = anchor ? anchorRect(anchor) : null;
      if (!b) return;
      const menuH = 320;
      // The part of the screen really visible: on a phone the keyboard covers the bottom of it.
      const vv = window.visualViewport;
      const top0 = vv ? vv.offsetTop / b.zoom : 0;
      const bottom0 = vv ? (vv.offsetTop + vv.height) / b.zoom : b.vh;
      const spaceBelow = bottom0 - b.bottom;
      const spaceAbove = b.top - top0;
      const up = spaceBelow < menuH + 12 && spaceAbove > spaceBelow;
      const maxH = Math.max(140, Math.min(menuH, (up ? spaceAbove : spaceBelow) - 12));
      // Never past either screen edge: a narrow trigger near the right of a phone used to push the 280px list off-screen.
      const width = Math.min(Math.max(b.width, 280), b.vw - 16);
      setPos({ left: Math.max(8, Math.min(b.left, b.vw - width - 8)), width, top: up ? b.top - 6 : b.bottom + 6, up, vw: b.vw, vh: b.vh, maxH });
    };
    place();
    // Focus the search box once the portal has painted.
    const t = window.setTimeout(() => searchRef.current?.focus(), 0);
    const onDoc = (e: MouseEvent) => {
      const t = e.target as Node;
      if (boxRef.current?.contains(t) || btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    // Typing in the search box: the phone's keyboard opening resizes and scrolls the page — the list
    // follows its box then (it used to close, so on a phone nobody could be added). Otherwise a page scroll closes it.
    const typing = () => !!searchRef.current && document.activeElement === searchRef.current;
    const onScroll = (e: Event) => {
      if (menuRef.current && e.target instanceof Node && menuRef.current.contains(e.target)) return;
      if (typing()) place();
      else setOpen(false);
    };
    const onResize = () => place();
    const vv = window.visualViewport;
    // Escape closes the list only — captured before the sheet's own handler.
    const onEsc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onEsc, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize);
    vv?.addEventListener("resize", onResize);
    vv?.addEventListener("scroll", onResize);
    return () => {
      window.clearTimeout(t);
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onEsc, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onResize);
      vv?.removeEventListener("resize", onResize);
      vv?.removeEventListener("scroll", onResize);
    };
  }, [open]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      setOpen(false);
      btnRef.current?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(options.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const o = options[active];
      if (o) toggle(o.id);
    } else if (e.key === "Tab") {
      setOpen(false);
    }
  };

  return (
    <div className={cn("relative", className)}>
      {/* The chips' remove controls are real buttons, so they sit BESIDE the
          trigger (never inside it): the box looks like one control, the
          trigger is the empty part of it. */}
      <div ref={boxRef} className={cn(controlClass, "flex min-h-10 items-center gap-2 py-1.5 focus-within:border-ink focus-within:ring-[3px] focus-within:ring-ink/10", open && "border-ink")}>
        <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          {!single &&
            selected.map((u) => (
              <span key={u.id} className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-canvas py-0.5 pl-0.5 pr-1 text-xs font-medium text-ink ring-1 ring-inset ring-line" title={u.name ?? undefined}>
                <Avatar user={u} size="xs" />
                <span data-nowrap className="min-w-0 max-w-[140px] truncate">{u.name}</span>
                <button type="button" onClick={() => toggle(u.id)} className="tap shrink-0 rounded-full p-0.5 [--tap:28px] text-ink-subtle hover:bg-surface hover:text-ink" aria-label={`Remove ${u.name}`}>
                  <IconX size={12} />
                </button>
              </span>
            ))}
          <button
            ref={btnRef}
            id={id}
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-haspopup="listbox"
            aria-expanded={open}
            className="flex min-h-7 min-w-[6rem] flex-1 items-center justify-between gap-2 text-left outline-none focus:outline-none focus-visible:outline-hidden"
          >
            <span className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
              {single && selected[0] ? (
                <span className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full bg-canvas py-0.5 pl-0.5 pr-2 text-xs font-medium text-ink ring-1 ring-inset ring-line" title={selected[0].name ?? undefined}>
                  <Avatar user={selected[0]} size="xs" />
                  <span className="min-w-0 max-w-[160px] truncate">{selected[0].name}</span>
                </span>
              ) : selected.length === 0 ? (
                <span className="text-ink-subtle">{placeholder}</span>
              ) : (
                <span className="text-[12px] text-ink-subtle">{value.length < max ? "Add…" : "Full"}</span>
              )}
            </span>
            <IconChevronDown size={16} className={cn("shrink-0 text-ink-subtle transition-transform", open && "rotate-180")} />
          </button>
        </span>
      </div>

      {open &&
        pos &&
        createPortal(
          <div
            ref={menuRef}
            style={{ position: "fixed", left: pos.left, width: pos.width, maxHeight: pos.maxH, ...(pos.up ? { bottom: pos.vh - pos.top } : { top: pos.top }) }}
            role="listbox"
            aria-multiselectable={!single}
            onKeyDown={onKey}
            className="z-[200] flex max-h-80 animate-scale-in flex-col overflow-hidden rounded-xl border border-line/80 bg-surface shadow-pop ring-1 ring-ink/5"
          >
            <div className="relative border-b border-line p-2">
              <IconSearch size={14} className="pointer-events-none absolute left-4.5 top-1/2 -translate-y-1/2 text-ink-subtle" />
              <input
                ref={searchRef}
                value={q}
                onChange={(e) => {
                  setQ(e.target.value);
                  setActive(0);
                }}
                placeholder="Search by name or team…"
                className={cn(controlClass, "h-9 pl-8 text-[13px]")}
                aria-label="Search teammates"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
              {options.length === 0 ? (
                <p className="px-3 py-6 text-center text-xs text-ink-subtle">No one matches.</p>
              ) : (
                options.map((u, i) => {
                  const on = value.includes(u.id);
                  const full = !on && !single && value.length >= max;
                  return (
                    <button
                      key={u.id}
                      type="button"
                      role="option"
                      aria-selected={on}
                      disabled={full}
                      onMouseEnter={() => setActive(i)}
                      onClick={() => toggle(u.id)}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left text-sm transition-colors disabled:opacity-40",
                        i === active ? "bg-canvas" : "hover:bg-canvas",
                        on && "font-medium text-ink"
                      )}
                    >
                      <Avatar user={u} size="sm" />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate" title={u.name ?? undefined}>{u.name}</span>
                        <span className="block truncate text-[11px] text-ink-subtle">
                          {DEPARTMENT_META[u.department]?.label ?? u.department}
                          {!u.is_active && " · deactivated"}
                        </span>
                      </span>
                      {on && <IconCheck size={15} className="shrink-0 text-brand-600" />}
                    </button>
                  );
                })
              )}
            </div>
            {!single && (
              <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-[11px] text-ink-subtle">
                <span>
                  {value.length} of {max} selected
                </span>
                <button type="button" onClick={() => setOpen(false)} className="font-medium text-brand-700 hover:text-brand-800">
                  Done
                </button>
              </div>
            )}
          </div>,
          document.body
        )}
    </div>
  );
}
