"use client";

import { Component, type ReactNode } from "react";
import { LoadError } from "@/components/ui/misc";
import { reportClientError } from "@/components/error-reporter";

/**
 * Keeps one broken widget (attachment viewer, recordings player, MOM, a deck slide,
 * an analytics chart) from blanking the whole screen: it shows the panel's usual
 * "Couldn't load this" card with a retry instead, and reports the error once.
 * `fallback` replaces that card where a card would not fit (an overlay, a slide).
 */
export class SectionBoundary extends Component<{ children: ReactNode; name: string; fallback?: ReactNode | ((retry: () => void) => ReactNode) }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: unknown) {
    try {
      console.error(`[panel] ${this.props.name} crashed:`, error);
    } catch {}
    reportClientError(error, "boundary", this.props.name);
  }

  private retry = () => this.setState({ failed: false });

  render() {
    if (!this.state.failed) return this.props.children;
    const { fallback } = this.props;
    if (typeof fallback === "function") return fallback(this.retry);
    if (fallback !== undefined) return fallback;
    return <LoadError onRetry={this.retry} title="Couldn't show this" />;
  }
}
