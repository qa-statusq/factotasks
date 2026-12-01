"use client";

import dynamic from "next/dynamic";
import type { ComponentProps } from "react";
import type { AttachmentViewer as Viewer } from "@/components/attachment-viewer";
import { SectionBoundary } from "@/components/section-boundary";

const load = () => import("@/components/attachment-viewer");
const LazyViewer = dynamic(() => load().then((m) => m.AttachmentViewer));

/** Fetch the viewer's code ahead of the first click (idle time), so it still opens at once. */
export function preloadAttachmentViewer() {
  if (typeof window === "undefined") return;
  const go = () => void load().catch(() => {});
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(go, { timeout: 4000 });
  else window.setTimeout(go, 1500);
}

/**
 * The full-screen file viewer, loaded on first use (it brings the zoom, PDF and
 * spreadsheet code with it) and fenced by an error boundary so a file that breaks
 * it can't take the page down with it.
 */
export function AttachmentViewer(props: ComponentProps<typeof Viewer>) {
  return (
    <SectionBoundary name="attachment-viewer">
      <LazyViewer {...props} />
    </SectionBoundary>
  );
}
