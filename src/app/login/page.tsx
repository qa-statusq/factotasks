"use client";

import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/field";
import { Spinner } from "@/components/ui/misc";
import { Logo } from "@/components/ui/logo";
import { postJson } from "@/lib/http";
import { clearAllCache } from "@/lib/client-cache";
import { IconEye, IconEyeOff } from "@/components/ui/icons";


/** Where to land after sign-in: a same-origin path from ?next=, else home. */
function nextPath(): string {
  try {
    const n = new URLSearchParams(window.location.search).get("next") || "";
    if (!n.startsWith("/") || /[\\\s]/.test(n)) return "/";
    // Resolve it like the browser will and keep it only if it stays here.
    const u = new URL(n, window.location.origin);
    if (u.origin !== window.location.origin || u.pathname.startsWith("/login")) return "/";
    return u.pathname + u.search + u.hash;
  } catch {
    return "/";
  }
}

export default function LoginPage() {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPw, setShowPw] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const emailRef = useRef<HTMLInputElement>(null);
  // ?signedout / ?expired did their job on the way in (the proxy expired the cookie). Drop them
  // from the address bar so reloading this tab later can't sign out a session made since.
  useEffect(() => {
    const u = new URL(window.location.href);
    if (!u.searchParams.has("signedout") && !u.searchParams.has("expired")) return;
    u.searchParams.delete("signedout");
    u.searchParams.delete("expired");
    window.history.replaceState(window.history.state, "", u.pathname + u.search + u.hash);
  }, []);
  const passwordRef = useRef<HTMLInputElement>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (loading) return;
    const mail = email.trim();
    if (!mail || !password) {
      setError(!mail ? "Enter your email address." : "Enter your password.");
      (!mail ? emailRef : passwordRef).current?.focus();
      return;
    }
    setLoading(true);
    setError("");
    const { ok, data } = await postJson("/api/auth/login", { email: mail, password });
    if (ok) {
      // A different account may have used this tab before — nothing cached may
      // survive into this session.
      clearAllCache();
      // HARD replace: consumes the /login history entry and boots the authed
      // app in a brand-new document. Keep the spinner up while it swaps.
      window.location.replace(data?.mustChangePassword ? `/set-password?next=${encodeURIComponent(nextPath())}` : nextPath());
      return;
    }
    setLoading(false);
    setError(data?.error || "Incorrect email or password.");
  }

  return (
    <div className="flex min-h-screen supports-[min-height:1svh]:min-h-svh flex-col bg-canvas">
      <main className="flex flex-1 flex-col items-center justify-center px-5 py-10">
        <div className="w-full max-w-[380px]">
          <div className="mb-7 flex animate-rise flex-col items-center text-center">
            <Logo size={44} />
            <h1 className="mt-5 text-[24px] font-semibold leading-tight tracking-[-0.025em] text-ink">Sign in to FactoTasks</h1>
            <p className="mt-1.5 text-[13.5px] text-ink-muted">Your tasks, releases and this week&rsquo;s meeting.</p>
          </div>

          <form onSubmit={submit} className="flex animate-rise flex-col gap-4 rounded-2xl border border-line/80 bg-surface p-5 shadow-card [animation-delay:60ms] sm:p-6">
            <Field label="Work email">
              <Input
                ref={emailRef}
                type="email"
                value={email}
                onChange={(e) => {
                  setEmail(e.target.value);
                  if (error) setError("");
                }}
                placeholder="you@company.com"
                autoFocus
                autoComplete="username"
                className="h-11"
              />
            </Field>
            <Field label="Password">
              <div className="relative">
                <Input
                  ref={passwordRef}
                  type={showPw ? "text" : "password"}
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError("");
                  }}
                  placeholder="Your password"
                  autoComplete="current-password"
                  className="h-11 pr-11"
                />
                <button
                  type="button"
                  onClick={() => setShowPw((v) => !v)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md p-1.5 text-ink-subtle transition-colors hover:text-ink"
                  aria-label={showPw ? "Hide password" : "Show password"}
                  title={showPw ? "Hide password" : "Show password"}
                >
                  {showPw ? <IconEyeOff size={18} /> : <IconEye size={18} />}
                </button>
              </div>
            </Field>
            {error && (
              <p role="alert" className="animate-fade-in rounded-lg bg-red-50 px-3 py-2 text-[13px] text-red-700 ring-1 ring-inset ring-red-100">
                {error}
              </p>
            )}
            <Button size="lg" className="mt-1 w-full" disabled={loading}>
              {loading ? <Spinner className="text-white" /> : "Sign in"}
            </Button>
          </form>

          <p className="mt-5 animate-rise text-center text-[12.5px] leading-relaxed text-ink-subtle [animation-delay:120ms]">
            New here? Your admin creates your account and shares a temporary password.
          </p>
        </div>
      </main>
      <footer className="flex items-center justify-center gap-2 px-5 pb-6 text-[12px] text-ink-subtle">
        <span className="font-medium text-ink-muted">FactoTasks</span>
        <span aria-hidden>·</span>
        <span>Version Systems Private Limited</span>
      </footer>
    </div>
  );
}
