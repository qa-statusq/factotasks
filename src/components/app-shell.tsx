"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { cn } from "@/lib/cn";
import { Logo, BrandName } from "@/components/ui/logo";
import { buttonClass } from "@/components/ui/button";
import { useModalChrome } from "@/components/ui/use-modal-chrome";
import { ToastProvider, useToast } from "@/components/ui/toast";
import { DialogProvider } from "@/components/ui/dialog";
import { SessionProvider, useSession } from "@/components/providers/session-provider";
import { ThemeSync } from "@/lib/theme";
import { ThemeQuick } from "@/components/theme-picker";
import { RecorderProvider } from "@/lib/use-recorder";
import { TranscriptRunner } from "@/components/transcript-runner";
import { ErrorReporter } from "@/components/error-reporter";
import { RecorderOverlay } from "@/components/recording-controls";
import { ClockProvider } from "@/components/providers/clock-provider";
import { TaskComposerProvider, useTaskComposer } from "@/components/task-composer";
import { useCachedFetch, prefetch } from "@/lib/client-cache";
import { useLiveUpdates } from "@/lib/use-live-updates";
import { signOut } from "@/lib/signout";
import { displayName } from "@/lib/name";
import { compactCount } from "@/lib/format";
import { Avatar } from "@/components/ui/avatar";
import { Spinner } from "@/components/ui/misc";
import DocumentTitle from "@/components/document-title";
import { NavTracker } from "@/lib/nav-history";
import { PushPrompt } from "@/components/push-prompt";
import { usePushBridge } from "@/lib/use-push-bridge";
import { ScrollToTop } from "@/components/ui/scroll-to-top";
import { StickyContextBar } from "@/components/ui/context-bar";
import { useScrolled } from "@/lib/use-scrolled";
import { useOnChange } from "@/lib/use-on-change";
import { IconApps, IconDashboard, IconTasks, IconRocket, IconPresentation, IconUserCheck, IconAnalytics, IconUsers, IconActivity, IconSettings, IconHelp, IconKeyboard, IconLogout, IconUser, IconPlus, IconBell, IconChevronDown, IconPlay, IconChat, IconSparkle, IconCheckCircle, IconSun } from "@/components/ui/icons";
import { startChat, stopChat, unreadTotal, useChatStore } from "@/lib/chat/client";
import { QuickChatDock } from "@/components/chat/quick-chat";
import { ChatSearchHost, openAsk } from "@/components/chat/quick-switcher";
import { ScrollManager } from "@/components/app-shell-scroll";
import { NetworkStrip } from "@/components/app-shell-network";

/** Which-screen-am-I context for the fixed bar that appears on scroll. Detail
 * pages (a task, an app, a meeting) show their own identity bar instead. */
function screenContext(pathname: string): { label: string; icon: React.ReactNode } | null {
  if (pathname === "/tasks") return { label: "Tasks", icon: <IconTasks size={15} /> };
  if (pathname === "/apps") return { label: "Apps", icon: <IconApps size={15} /> };
  if (pathname === "/releases") return { label: "Releases", icon: <IconRocket size={15} /> };
  if (pathname === "/meetings") return { label: "Meetings", icon: <IconPresentation size={15} /> };
  if (pathname === "/meetings/series") return { label: "Meeting series", icon: <IconPresentation size={15} /> };
  if (pathname === "/recordings") return { label: "Recordings", icon: <IconPlay size={15} /> };
  if (pathname === "/standup") return { label: "Standup", icon: <IconSun size={15} /> };
  if (pathname === "/decisions") return { label: "Decisions", icon: <IconCheckCircle size={15} /> };
  if (pathname === "/approvals") return { label: "Approvals", icon: <IconUserCheck size={15} /> };
  if (pathname === "/analytics") return { label: "Analytics", icon: <IconAnalytics size={15} /> };
  if (pathname === "/team") return { label: "People", icon: <IconUsers size={15} /> };
  if (pathname === "/team/workload") return { label: "Workload", icon: <IconUsers size={15} /> };
  if (pathname === "/releases/compare") return { label: "Compare versions", icon: <IconRocket size={15} /> };
  if (pathname === "/activity") return { label: "Activity", icon: <IconActivity size={15} /> };
  if (pathname === "/settings") return { label: "Settings", icon: <IconSettings size={15} /> };
  if (pathname === "/notifications") return { label: "Inbox", icon: <IconBell size={15} /> };
  if (pathname === "/profile") return { label: "Profile", icon: <IconUser size={15} /> };
  if (pathname === "/guide") return { label: "Help & guide", icon: <IconHelp size={15} /> };
  if (pathname === "/shortcuts") return { label: "Keyboard shortcuts", icon: <IconKeyboard size={15} /> };
  return null;
}

function ScreenContextBar() {
  const pathname = usePathname();
  const scrolled = useScrolled(120);
  const ctx = screenContext(pathname);
  if (!ctx) return null;
  return (
    <StickyContextBar show={scrolled}>
      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-canvas text-ink-muted ring-1 ring-inset ring-line">
        {ctx.icon}
      </span>
      <span className="min-w-0 truncate text-sm font-semibold text-ink" title={ctx.label}>{ctx.label}</span>
    </StickyContextBar>
  );
}


/** (037) Screens a meetings-only member may open. A task opened from a meeting
 * (/tasks/<id>) stays reachable; the task lists, apps, releases, analytics,
 * people and the dashboard send them to Meetings. */
// iOS Safari applies :active to a tapped element only when a touchstart listener exists; this empty,
// passive one (added once, never blocks scrolling) lets the `.press` tap tint show on iPhones too.
if (typeof document !== "undefined") document.addEventListener("touchstart", () => {}, { passive: true });

const MEETINGS_ONLY_PATHS =/^\/(meetings|recordings|decisions|notifications|chat|profile|guide|shortcuts)(\/|$)|^\/tasks\/[^/]+$/;

function useMeetingsOnlyRedirect(on: boolean) {
  const pathname = usePathname();
  const router = useRouter();
  useEffect(() => {
    if (on && !MEETINGS_ONLY_PATHS.test(pathname)) router.replace("/meetings");
  }, [on, pathname, router]);
}

/**
 * Panel-wide keyboard shortcuts (documented on /shortcuts): "g then letter"
 * jumps between screens, "c" opens the task composer, "?" opens the shortcuts
 * screen. Never fires while typing or while an overlay owns the keyboard.
 */
function GlobalShortcuts({ isAdmin, meetings, meetingsOnly }: { isAdmin: boolean; meetings: boolean; meetingsOnly: boolean }) {
  const router = useRouter();
  const composer = useTaskComposer();
  const gAtRef = useRef(0);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (document.querySelector('[role="menu"], [role="listbox"], [aria-modal="true"]')) return;
      if (e.key === "?") {
        e.preventDefault();
        router.push("/shortcuts");
        return;
      }
      const k = e.key.toLowerCase();
      if (k === "c" && !meetingsOnly && !e.shiftKey && Date.now() - gAtRef.current > 1500) {
        e.preventDefault();
        composer.open();
        return;
      }
      if (k === "g" && !e.shiftKey) {
        gAtRef.current = Date.now();
        return;
      }
      if (Date.now() - gAtRef.current < 1500) {
        const dest: Record<string, string | undefined> = meetingsOnly ? { m: "/meetings", n: "/notifications", h: "/guide", c: "/chat" } : {
          c: "/chat",
          d: "/",
          t: "/tasks",
          a: "/apps",
          r: "/releases",
          m: meetings ? "/meetings" : undefined,
          o: "/analytics",
          e: "/team",
          n: "/notifications",
          p: isAdmin ? "/approvals" : undefined,
          v: isAdmin ? "/activity" : undefined,
          s: isAdmin ? "/settings" : undefined,
          h: "/guide",
        };
        const to = dest[k];
        if (to) {
          e.preventDefault();
          gAtRef.current = 0;
          router.push(to);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [router, isAdmin, meetings, meetingsOnly, composer]);
  return null;
}


/* ------------------------------- profile ---------------------------------- */

function ProfileMenu({
  me,
  active,
  onLogout,
  onNavigate,
}: {
  me: { email?: string; role?: string; first_name?: string | null; last_name?: string | null; color?: string; title?: string | null } | null;
  active: boolean;
  onLogout: () => void;
  onNavigate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open]);

  const name = displayName(me?.first_name, me?.last_name);
  return (
    <div ref={rootRef} className="relative">
      {open && (
        <div role="menu" aria-label="Account menu" className="absolute inset-x-0 bottom-[calc(100%+8px)] z-10 animate-scale-in overflow-hidden rounded-xl border border-line/80 bg-surface shadow-pop ring-1 ring-ink/5">
          <div className="border-b border-line px-3.5 py-2.5">
            <div className="truncate text-sm font-semibold text-ink" title={name || undefined}>{name || me?.email || "…"}</div>
            <div className="truncate text-xs text-ink-subtle">
              {name && me?.email ? <>{me.email} · </> : null}
              <span className="capitalize">{me?.role || ""}</span>
            </div>
          </div>
          <div className="p-1">
            <Link href="/guide" role="menuitem" onClick={() => { setOpen(false); onNavigate(); }} className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas hover:text-ink">
              <IconHelp size={16} />
              Help & guide
            </Link>
            <Link href="/shortcuts" role="menuitem" onClick={() => { setOpen(false); onNavigate(); }} className="hidden items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas hover:text-ink lg:flex">
              <IconKeyboard size={16} />
              Keyboard shortcuts
            </Link>
            <Link
              href="/profile"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onNavigate();
              }}
              className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-canvas hover:text-ink"
            >
              <IconUser size={16} />
              View profile
            </Link>
            <div className="my-1 border-t border-line" />
            <ThemeQuick />
            <div className="my-1 border-t border-line" />
            <button
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onLogout();
              }}
              className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm font-medium text-ink-muted transition-colors hover:bg-red-50 hover:text-red-600"
            >
              <IconLogout size={16} />
              Sign out
            </button>
          </div>
        </div>
      )}

      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={me?.email || undefined}
        className={cn(
          "flex w-full items-center gap-3 rounded-xl border bg-surface px-3 py-2.5 text-left transition-colors",
          open || active ? "border-brand-200 bg-canvas/60" : "border-line hover:bg-canvas"
        )}
      >
        <Avatar user={me} size="lg" className="h-9 w-9 text-xs" />
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-semibold text-ink" title={name || undefined}>{name || me?.email || "…"}</div>
          <div className="truncate text-[11px] leading-snug text-ink-subtle">{me?.title || <span className="capitalize">{me?.role || ""}</span>}</div>
        </div>
        <IconChevronDown size={15} className={cn("shrink-0 text-ink-subtle transition-transform", open ? "rotate-0" : "rotate-180")} />
      </button>
    </div>
  );
}

function MobileDrawer({ onClose, children }: { onClose: () => void; children: React.ReactNode }) {
  useModalChrome(onClose);
  return (
    <div className="fixed inset-0 z-40 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigation menu">
      <div className="absolute inset-0 bg-black/55" onClick={onClose} />
      <aside className="absolute inset-y-0 left-0 w-72 max-w-[85vw] animate-slide-in-left rounded-r-2xl border-r border-line/80 bg-surface shadow-pop ring-1 ring-ink/5">{children}</aside>
    </div>
  );
}

/* -------------------------------- shell ----------------------------------- */

/** What the server already knows about the signed-in person when it draws the
 * page (from the session cookie and a small menu hint), so the sidebar is
 * right in the very first paint instead of growing once the session loads. */
export interface NavHint {
  admin: boolean;
  /** Takes part in at least one meeting series (Meetings + Recordings). */
  series: boolean;
  /** (037) A member with meetings-only access: Meetings, Recordings, Inbox and profile only. */
  meetingsOnly?: boolean;
}

export default function AppShell({ children, navHint }: { children: React.ReactNode; navHint?: NavHint }) {
  const pathname = usePathname();
  const bare = pathname === "/login" || pathname === "/set-password" || pathname.startsWith("/share/");
  // The presentation deck is full-screen by design: no sidebar, no header.
  const presenting = /^\/meetings\/[^/]+\/(present|print)$/.test(pathname);

  if (bare)
    return (
      <ToastProvider>
        <DialogProvider>{children}</DialogProvider>
      </ToastProvider>
    );

  return (
    <ToastProvider>
      <DialogProvider>
        <SessionProvider>
          <ThemeSync />
          <ClockProvider>
            <RecorderProvider>
              <TaskComposerProvider>{presenting ? children : <Shell navHint={navHint}>{children}</Shell>}</TaskComposerProvider>
              <RecorderOverlay />
              <SignedInRunner />
              {/* Uncaught browser errors reach the server's error log (signed-in pages only). */}
              <ErrorReporter />
              {/* Remembers the pages visited in this tab, so a page that has to close returns to where you came from. */}
              <Suspense fallback={null}>
                <NavTracker />
              </Suspense>
            </RecorderProvider>
          </ClockProvider>
        </SessionProvider>
      </DialogProvider>
    </ToastProvider>
  );
}

function Shell({ children, navHint }: { children: React.ReactNode; navHint?: NavHint }) {
  const pathname = usePathname();
  const { me, isAdmin } = useSession();
  // The menu: the live session once it is here, the server's hint until then (same answer, no shift).
  const navAdmin = me ? isAdmin : !!navHint?.admin;
  // (037) Meetings-only members get Meetings + Recordings (always, so they land somewhere) and nothing of the task side.
  const meetingsOnly = !navAdmin && (me ? !!me.meetings_only : !!navHint?.meetingsOnly);
  const navMeetings = meetingsOnly || (me ? isAdmin || ((me.series_ids?.length ?? 0) > 0 || (me.meeting_ids?.length ?? 0) > 0) : !!navHint?.admin || !!navHint?.series);
  const home = meetingsOnly ? "/meetings" : "/";
  // Redirect only on the live session: the cookie hint can be a load stale (access just widened).
  useMeetingsOnlyRedirect(meetingsOnly && !!me);
  // Keep the hint current for the next page load (who it belongs to + series membership + meetings-only; nothing private).
  useEffect(() => {
    if (!me) return;
    const value = `${me.id.slice(0, 8)}.${((me.series_ids?.length ?? 0) > 0 || (me.meeting_ids?.length ?? 0) > 0) ? "s" : "-"}${me.meetings_only && me.role !== "admin" ? "m" : ""}`;
    document.cookie = `ft_nav=${value}; path=/; max-age=31536000; samesite=strict${location.protocol === "https:" ? "; secure" : ""}`;
  }, [me]);
  const { toast } = useToast();
  const composer = useTaskComposer();
  // One tiny call feeds the inbox badge, the approvals badge and the tab title.
  const { data: counts } = useCachedFetch<{ unread?: number; approvals?: number }>("/api/notifications?limit=1");
  const unread = counts?.unread || 0;
  const approvals = counts?.approvals || 0;
  // Teammates' changes show up within a poll interval on whatever is on screen.
  useLiveUpdates();
  // Pushes refresh the inbox at once, show a quiet in-page note when the system one was held back
  // (this tab is already on that page), and badge the app icon.
  // Chat: the list (for the badge) and the live channel start once per tab after sign-in.
  const meId = me?.id;
  // Settings → Chat can switch it off (for members, or everyone): then no channel, no menu entry.
  const chatOn = me?.chat !== false;
  useEffect(() => {
    if (meId && chatOn) startChat(meId);
    else if (!chatOn) stopChat();
  }, [meId, chatOn]);
  const chatUnread = useChatStore((s) => unreadTotal(s.list));
  usePushBridge(unread + chatUnread);
  // The chat screen fills the window (no page padding, no footer); an open conversation on a phone
  // also drops the top bar and the bottom bar (it has its own header with Back).
  const chatMode = pathname === "/chat" || pathname.startsWith("/chat/");
  const inConversation = pathname.startsWith("/chat/");
  const headerRef = useRef<HTMLElement | null>(null);
  // On <html>, so toasts and floating panels (outside the shell) clear the bottom bar too (globals.css).
  useEffect(() => {
    document.documentElement.classList.toggle("has-bottom-bar", !inConversation);
  }, [inConversation]);
  // Phones: is the on-screen keyboard open? (html.kb-open + --kb-h = how much of the window it covers).
  // Android (interactive-widget=resizes-content) shrinks the page itself, so --kb-h stays 0 there; iOS Safari
  // only shrinks the visual viewport, so the keyboard's height is what's left over.
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv || !window.matchMedia("(pointer: coarse)").matches) return;
    const root = document.documentElement;
    const typing = () => {
      const el = document.activeElement as HTMLElement | null;
      return !!el && (el.tagName === "TEXTAREA" || el.isContentEditable || (el.tagName === "INPUT" && !["checkbox", "radio", "button", "submit", "file", "range", "color"].includes((el as HTMLInputElement).type)));
    };
    let base = window.innerHeight;
    const apply = () => {
      if (!typing()) base = Math.max(base, window.innerHeight);
      const covered = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
      const open = typing() && (covered > 80 || base - window.innerHeight > 80);
      root.classList.toggle("kb-open", open);
      root.style.setProperty("--kb-h", open && covered > 80 ? `${covered}px` : "0px");
    };
    const later = () => window.setTimeout(apply, 60);
    vv.addEventListener("resize", apply);
    vv.addEventListener("scroll", apply);
    window.addEventListener("resize", apply);
    document.addEventListener("focusin", later);
    document.addEventListener("focusout", later);
    apply();
    return () => {
      vv.removeEventListener("resize", apply);
      vv.removeEventListener("scroll", apply);
      window.removeEventListener("resize", apply);
      document.removeEventListener("focusin", later);
      document.removeEventListener("focusout", later);
      root.classList.remove("kb-open");
      root.style.removeProperty("--kb-h");
    };
  }, []);
  useEffect(() => {
    const el = headerRef.current;
    const root = document.documentElement;
    if (!el || typeof ResizeObserver === "undefined") {
      root.style.setProperty("--header-h", "0px");
      return;
    }
    const ro = new ResizeObserver(() => root.style.setProperty("--header-h", `${el.offsetHeight}px`));
    ro.observe(el);
    return () => ro.disconnect();
  }, [inConversation]);

  // bfcache guard: Safari restores fully-authed page snapshots even against
  // no-store — after a logout, Back could revive a frozen view of the dead
  // session. Reload so the proxy re-decides against the CURRENT session.
  useEffect(() => {
    const onShow = (e: PageTransitionEvent) => {
      if (e.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", onShow);
    return () => window.removeEventListener("pageshow", onShow);
  }, []);

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [pending, setPending] = useState<string | null>(null);
  useOnChange(pathname, () => {
    setDrawerOpen(false);
    setPending(null);
  });
  useEffect(() => {
    if (pending === null) return;
    const t = window.setTimeout(() => setPending(null), 12_000);
    return () => window.clearTimeout(t);
  }, [pending]);

  // Close the drawer if the viewport crosses lg while it is open (it is hidden
  // by CSS there, but its body-scroll lock would remain).
  useEffect(() => {
    if (!drawerOpen) return;
    const mq = window.matchMedia("(min-width: 1024px)");
    const sync = () => {
      if (mq.matches) setDrawerOpen(false);
    };
    sync();
    if (mq.addEventListener) mq.addEventListener("change", sync);
    else mq.addListener(sync);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", sync);
      else mq.removeListener(sync);
    };
  }, [drawerOpen]);

  const [signingOut, setSigningOut] = useState(false);
  async function logout() {
    if (signingOut) return;
    setSigningOut(true);
    const attempted = await signOut();
    if (!attempted) {
      setSigningOut(false);
      toast("You're offline — reconnect, then sign out.", "error");
    }
  }

  const item = (href: string, label: string, icon: React.ReactNode, active: boolean, trailing?: React.ReactNode, prefetchUrls?: string[]) => {
    const warm = prefetchUrls ? () => prefetchUrls.forEach(prefetch) : undefined;
    const isActive = pending !== null ? pending === href : active;
    return (
      <Link
        href={href}
        onPointerEnter={warm}
        onPointerDown={warm}
        onClick={() => {
          if (pathname !== href) setPending(href);
          setDrawerOpen(false);
        }}
        className={cn(
          "group relative flex items-center gap-2.5 rounded-lg px-3 py-1.5 text-[13.5px] font-medium transition-colors duration-150 [@media(min-height:54rem)]:py-[7px]",
          isActive ? "bg-brand-100/70 font-semibold text-ink" : "text-ink-muted hover:bg-ink/[0.04] hover:text-ink active:bg-ink/[0.07]"
        )}
      >
        {isActive && <span className="absolute -left-3 top-1/2 h-4 w-[3px] -translate-y-1/2 rounded-r-full bg-ink" />}
        <span className={cn("transition-colors", isActive ? "text-ink" : "text-ink-subtle group-hover:text-ink-muted")}>{icon}</span>
        <span className="flex-1 truncate">{label}</span>
        {trailing}
      </Link>
    );
  };

  const groupLabel = (text: string) => (
    <div className="px-3 pb-1 pt-3 text-[12px] font-medium text-ink-muted [@media(min-height:54rem)]:pt-4">{text}</div>
  );

  const countBadge = (n: number, tone: "amber" | "brand" = "amber") => <CountBadge n={n} tone={tone} />;

  const Nav = (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 pb-2">
        <Link
          href={home}
          onClick={() => {
            setPending(home);
            setDrawerOpen(false);
          }}
          className="flex items-center gap-2.5 px-5 pb-3 pt-4 [@media(min-height:54rem)]:pb-4 [@media(min-height:54rem)]:pt-5"
        >
          <Logo size={32} />
          <BrandName />
        </Link>
        {!meetingsOnly && (
        <div className="px-3 pb-1">
          <button
            type="button"
            onPointerDown={() => {
              prefetch("/api/users");
              prefetch("/api/apps");
            }}
            onClick={() => {
              setDrawerOpen(false);
              composer.open();
            }}
            className={buttonClass("primary", "md", "w-full justify-center")}
          >
            <IconPlus size={16} /> New task
          </button>
        </div>
        )}
        <div className="px-3 pb-1">
          <button
            type="button"
            onClick={() => {
              setDrawerOpen(false);
              openAsk();
            }}
            className="group flex h-9 w-full items-center gap-2.5 rounded-lg border border-line bg-canvas px-3 text-left text-[13.5px] font-medium text-ink-muted transition-colors hover:border-ink/20 hover:text-ink"
            title="Ask about tasks, meetings or messages — type or speak (Ctrl+K)"
          >
            <IconSparkle size={16} className="shrink-0 text-ink-subtle group-hover:text-ink" />
            <span className="min-w-0 flex-1 truncate">Ask anything…</span>
            <kbd className="hidden shrink-0 rounded border border-line bg-surface px-1 py-px text-[10.5px] font-medium text-ink-subtle lg:inline">Ctrl K</kbd>
          </button>
        </div>
      </div>

      <nav className="no-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 pb-2 pt-0.5">
        {groupLabel(meetingsOnly ? "Meetings" : "Work")}
        <div className="flex flex-col gap-1 [@media(min-height:54rem)]:gap-1.5">
          {!meetingsOnly && item("/", "Dashboard", <IconDashboard size={18} />, pathname === "/", undefined, ["/api/dashboard"])}
          {!meetingsOnly && item("/tasks", "Tasks", <IconTasks size={18} />, pathname === "/tasks" || pathname.startsWith("/tasks/"), undefined, ["/api/tasks?scope=open", "/api/apps", "/api/users"])}
          {!meetingsOnly && item("/standup", "Standup", <IconSun size={18} />, pathname === "/standup", undefined, ["/api/standup"])}
          {!meetingsOnly && item("/apps", "Apps", <IconApps size={18} />, pathname === "/apps" || pathname.startsWith("/apps/"), undefined, ["/api/apps"])}
          {!meetingsOnly && item("/releases", "Releases", <IconRocket size={18} />, pathname === "/releases", undefined, ["/api/releases", "/api/apps"])}
          {navMeetings && item("/meetings", "Meetings", <IconPresentation size={18} />, pathname === "/meetings" || pathname.startsWith("/meetings/"), undefined, ["/api/meetings"])}
          {navMeetings && item("/recordings", "Recordings", <IconPlay size={18} />, pathname === "/recordings", undefined, ["/api/recordings"])}
          {navMeetings && item("/decisions", "Decisions", <IconCheckCircle size={18} />, pathname === "/decisions", undefined, ["/api/decisions"])}
          {navAdmin && item("/approvals", "Approvals", <IconUserCheck size={18} />, pathname === "/approvals", countBadge(approvals), ["/api/tasks?scope=approvals"])}
          {!meetingsOnly && item("/analytics", "Analytics", <IconAnalytics size={18} />, pathname === "/analytics", undefined, [])}
        </div>

        {groupLabel(meetingsOnly ? "You" : "Team")}
        <div className="flex flex-col gap-1 [@media(min-height:54rem)]:gap-1.5">
          {!meetingsOnly && item("/team", "People", <IconUsers size={18} />, pathname === "/team", undefined, ["/api/team"])}
          {item("/notifications", "Inbox", <IconBell size={18} />, pathname === "/notifications", countBadge(unread, "brand"), ["/api/notifications?limit=30"])}
          {chatOn && item("/chat", "Chat", <IconChat size={18} />, chatMode, countBadge(chatUnread, "brand"))}
          {navAdmin && item("/activity", "Activity", <IconActivity size={18} />, pathname === "/activity")}
          {navAdmin && item("/settings", "Settings", <IconSettings size={18} />, pathname === "/settings", undefined, ["/api/settings"])}
        </div>
      </nav>

      <div className="flex shrink-0 flex-col gap-1.5 px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 [@media(min-height:54rem)]:gap-2">
        <ProfileMenu me={me} active={pathname === "/profile"} onLogout={logout} onNavigate={() => setDrawerOpen(false)} />
      </div>
    </div>
  );

  return (
    <div className="min-h-screen supports-[min-height:1svh]:min-h-svh pt-[var(--offline-h,0px)] transition-[padding] duration-300 motion-reduce:transition-none">
      <DocumentTitle />
      <NetworkStrip />
      {pending !== null && (
        <div className="pointer-events-none fixed inset-x-0 top-0 z-[90] h-0.5 overflow-hidden" role="progressbar" aria-label="Loading page">
          <div className="h-full w-1/3 rounded-full bg-brand-500 animate-nav-progress motion-reduce:animate-pulse" />
        </div>
      )}
      {signingOut && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-canvas/80 px-6" role="status" aria-live="polite">
          <div className="flex items-center gap-3 rounded-xl border border-line/80 bg-surface px-5 py-3.5 shadow-pop ring-1 ring-ink/5">
            <Spinner className="text-brand-600" />
            <span className="text-sm font-medium text-ink">Signing out…</span>
          </div>
        </div>
      )}
      <ScreenContextBar />
      <ScrollToTop />
      <ScrollManager />
      <GlobalShortcuts isAdmin={!!isAdmin} meetings={navMeetings} meetingsOnly={meetingsOnly} />
      <ChatSearchHost />
      {chatOn && <QuickChatDock />}
      <aside className="fixed inset-y-0 left-0 hidden w-64 border-r border-line/70 bg-surface lg:block">{Nav}</aside>

      {drawerOpen && <MobileDrawer onClose={() => setDrawerOpen(false)}>{Nav}</MobileDrawer>}

      {!inConversation && (
      <header ref={headerRef} className="glass sticky top-[var(--offline-h,0px)] z-20 flex items-center justify-between border-b border-line/70 px-4 py-3 transition-[top] duration-300 motion-reduce:transition-none lg:hidden">
        <div className="flex items-center gap-1">
          <button onClick={() => setDrawerOpen(true)} className="tap [--tap:40px] rounded-md p-1.5 text-ink-muted hover:bg-canvas hover:text-ink" aria-label="Open menu">
            <svg width={22} height={22} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
              <path d="M3 6h18M3 12h18M3 18h18" />
            </svg>
          </button>
          <Link href={home} className="flex items-center gap-2">
            <Logo size={28} />
            <BrandName />
          </Link>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" onClick={openAsk} aria-label="Ask anything" title="Ask anything" className="tap rounded-md p-1.5 text-ink-muted hover:bg-canvas hover:text-ink">
            <IconSparkle size={20} />
          </button>
          <Link href="/notifications" aria-label={unread ? `Inbox, ${unread} unread` : "Inbox"} className="tap relative rounded-md p-1.5 text-ink-muted hover:bg-canvas hover:text-ink">
            <IconBell size={20} />
            {unread > 0 && <BumpOnRise value={unread} className="absolute right-1 top-1 h-2 w-2 rounded-full bg-brand-600 ring-2 ring-surface" />}
          </Link>
          <Link href="/profile" aria-label="Profile" title="Profile" className="rounded-full p-0.5 transition-shadow hover:ring-2 hover:ring-brand-200">
            <Avatar user={me} size="md" />
          </Link>
        </div>
      </header>
      )}

      {chatMode ? (
        <main className="min-w-0 lg:pl-64">{children}</main>
      ) : (
      <main className="flex min-h-screen supports-[min-height:1svh]:min-h-svh min-w-0 flex-col pb-[var(--bottom-bar-h,0px)] lg:pl-64">
        <div className="mx-auto w-full max-w-[1600px] min-w-0 flex-1 overflow-x-clip px-4 py-6 sm:px-6 sm:py-8 lg:px-10 xl:px-14">
          <PushPrompt />
          {children}
        </div>
        <footer className="border-t border-line/70 px-4 py-5 sm:px-6 lg:px-10 xl:px-14">
          <div className="mx-auto flex max-w-[1600px] items-center gap-2 text-xs text-ink-subtle">
            <Logo size={16} className="opacity-80" />
            <span className="font-medium">FactoTasks</span>
            <span className="text-line">·</span>© Version Systems Private Limited
          </div>
        </footer>
      </main>
      )}
      {!inConversation && (
        <BottomBar
          pathname={pathname}
          items={(meetingsOnly
              ? [
                  { href: "/meetings", label: "Meetings", icon: <IconPresentation size={21} /> },
                  { href: "/recordings", label: "Recordings", icon: <IconPlay size={21} /> },
                  { href: "/chat", label: "Chat", icon: <IconChat size={21} />, badge: chatUnread },
                  { href: "/notifications", label: "Inbox", icon: <IconBell size={21} />, badge: unread },
                ]
              : [
                  { href: "/", label: "Home", icon: <IconDashboard size={21} /> },
                  { href: "/tasks", label: "Tasks", icon: <IconTasks size={21} /> },
                  { href: "/chat", label: "Chat", icon: <IconChat size={21} />, badge: chatUnread },
                  navMeetings ? { href: "/meetings", label: "Meetings", icon: <IconPresentation size={21} /> } : { href: "/apps", label: "Apps", icon: <IconApps size={21} /> },
                  { href: "/notifications", label: "Inbox", icon: <IconBell size={21} />, badge: unread },
                ]
          ).filter((it) => chatOn || it.href !== "/chat")}
        />
      )}
    </div>
  );
}

/** Phones: the five screens people use most, one tap away (hidden on wide screens, where the side menu is). */
function BottomBar({ pathname, items }: { pathname: string; items: { href: string; label: string; icon: React.ReactNode; badge?: number }[] }) {
  return (
    <nav aria-label="Main" data-bottom-bar className="glass fixed inset-x-0 bottom-0 z-30 flex border-t border-line/70 pb-[env(safe-area-inset-bottom)] lg:hidden">
      {items.map((it) => {
        const active = it.href === "/" ? pathname === "/" : pathname === it.href || pathname.startsWith(`${it.href}/`);
        return (
          <Link
            key={it.href}
            href={it.href}
            aria-current={active ? "page" : undefined}
            aria-label={it.badge ? `${it.label}, ${it.badge} unread` : it.label}
            className={cn("relative flex h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-medium", active ? "text-ink" : "text-ink-subtle")}
          >
            <span className="relative">
              {it.icon}
              {!!it.badge && (
                <span className="absolute -right-2.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full bg-red-600 px-1 text-[10px] font-bold leading-none text-white ring-2 ring-surface">
                  {it.badge > 99 ? "99+" : it.badge}
                </span>
              )}
            </span>
            {it.label}
          </Link>
        );
      })}
    </nav>
  );
}

/** Recording action items keep moving from any page an ADMIN has open (only admins make them; no requests otherwise). */
function SignedInRunner() {
  const { me, isAdmin } = useSession();
  return me && isAdmin ? <TranscriptRunner /> : null;
}

/**
 * A span that pops once (animate-bump) each time `value` goes UP after the first few
 * seconds on the page — a new notification or approval catches the eye; the counts
 * arriving on page load don't. Remounting via key restarts the CSS animation.
 */
function BumpOnRise({ value, className, children, title }: { value: number; className?: string; children?: React.ReactNode; title?: string }) {
  const prev = useRef(value);
  const since = useRef(0);
  const [pops, setPops] = useState(0);
  useEffect(() => {
    if (!since.current) since.current = Date.now();
    if (value > prev.current && Date.now() - since.current > 3000) setPops((p) => p + 1);
    prev.current = value;
  }, [value]);
  return (
    <span key={pops} title={title} className={cn(className, pops > 0 && "animate-bump")}>
      {children}
    </span>
  );
}

function CountBadge({ n, tone }: { n: number; tone: "amber" | "brand" }) {
  if (n <= 0) return null;
  return (
    <BumpOnRise
      value={n}
      title={String(n)}
      className={cn(
        "inline-flex h-5 min-w-5 items-center justify-center rounded-full px-1.5 text-[11px] font-bold tabular-nums ring-1 ring-inset",
        tone === "amber" ? "bg-amber-100 text-amber-800 ring-amber-600/15" : "bg-ink text-on-ink ring-ink"
      )}
    >
      {compactCount(n)}
    </BumpOnRise>
  );
}
