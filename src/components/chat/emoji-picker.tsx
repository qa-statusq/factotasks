"use client";

import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/cn";

/** Emoji for writing a message, by group. Plain Unicode: every phone and computer draws them itself. */
const GROUPS: { key: string; icon: string; label: string; list: string[] }[] = [
  {
    key: "smileys",
    icon: "😊",
    label: "Smileys",
    list: [
      "😀", "😃", "😄", "😁", "😆", "😅", "🤣", "😂", "🙂", "😉", "😊", "😇", "🥰", "😍", "🤩", "😘",
      "😋", "😛", "😜", "🤪", "😝", "🤗", "🤭", "🤫", "🤔", "🤐", "🤨", "😐", "😑", "😶", "😏", "😒",
      "🙄", "😬", "😌", "😔", "😪", "😴", "😷", "🤒", "🤕", "🤯", "🥳", "😎", "🤓", "🧐", "😕", "😟",
      "🙁", "😮", "😯", "😲", "😳", "🥺", "😦", "😧", "😨", "😰", "😥", "😢", "😭", "😱", "😖", "😣",
      "😞", "😓", "😩", "😫", "🥱", "😤", "😡", "😠", "🤬", "😈", "💀", "🤡", "👻", "🤖", "😺", "🙈",
    ],
  },
  {
    key: "gestures",
    icon: "👍",
    label: "People & hands",
    list: [
      "👍", "👎", "👌", "🤌", "✌️", "🤞", "🤟", "🤘", "🤙", "👈", "👉", "👆", "👇", "☝️", "✋", "🤚",
      "🖐️", "🖖", "👋", "👏", "🙌", "👐", "🤲", "🤝", "🙏", "✍️", "💪", "🫡", "🫶", "👀", "🧠", "🙋",
      "🙅", "🙆", "🤷", "🤦", "💁", "🙇", "🧑‍💻", "👨‍💻", "👩‍💻", "🧑‍🎨", "🧑‍🔧", "🏃", "🚶", "🧘",
    ],
  },
  {
    key: "hearts",
    icon: "❤️",
    label: "Hearts & symbols",
    list: [
      "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "🤎", "💔", "❣️", "💕", "💖", "💯", "✅", "☑️",
      "✔️", "❌", "❎", "➕", "➖", "❗", "❓", "⁉️", "‼️", "⚠️", "🚫", "⛔", "🔴", "🟠", "🟡", "🟢",
      "🔵", "🟣", "⚫", "⚪", "⭐", "🌟", "✨", "⚡", "🔥", "💥", "🎯", "🆕", "🆗", "🆙", "🔝", "🔁",
    ],
  },
  {
    key: "work",
    icon: "💼",
    label: "Work & things",
    list: [
      "💼", "📱", "💻", "🖥️", "⌨️", "🖱️", "🖨️", "📷", "🎥", "🎙️", "🎧", "🔋", "🔌", "💡", "🔦", "🛠️",
      "🔧", "🔨", "⚙️", "🧰", "🐛", "🧪", "🔍", "🔎", "🔒", "🔓", "🔑", "📌", "📍", "📎", "🖇️", "✏️",
      "📝", "📄", "📃", "📑", "📊", "📈", "📉", "🗂️", "📁", "📂", "📅", "📆", "🗓️", "⏰", "⏳", "⌛",
      "📦", "📧", "📨", "📣", "📢", "🔔", "🔕", "🏆", "🥇", "🎉", "🎊", "🎁", "🚀", "🛫", "🏁", "🚧",
    ],
  },
  {
    key: "food",
    icon: "☕",
    label: "Food & nature",
    list: [
      "☕", "🍵", "🥤", "🧃", "🍕", "🍔", "🍟", "🌮", "🍜", "🍛", "🍚", "🥗", "🍰", "🎂", "🍩", "🍪",
      "🍫", "🍬", "🍎", "🍌", "🍉", "🍇", "🥭", "🌞", "🌙", "⛅", "🌧️", "⛈️", "❄️", "🌈", "🌸", "🌻",
      "🌹", "🌴", "🍀", "🌍", "🐶", "🐱", "🦁", "🐯", "🐼", "🐵", "🦄", "🐝", "🦋", "🐢", "🐍", "🐞",
    ],
  },
];

const RECENT_KEY = "ft_emoji_recent";
const RECENT_MAX = 16;

function readRecent(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, RECENT_MAX) : [];
  } catch {
    return [];
  }
}

function rememberEmoji(e: string) {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify([e, ...readRecent().filter((x) => x !== e)].slice(0, RECENT_MAX)));
  } catch {
    /* private mode */
  }
}

/**
 * The emoji panel above the composer: tabs per group (and "Recent" once something was picked), a grid to
 * tap. It stays open for several picks; a click outside or Esc closes it.
 */
export function EmojiPicker({ onPick, onClose, ignore }: { onPick: (emoji: string) => void; onClose: () => void; ignore?: React.RefObject<HTMLElement | null> }) {
  const box = useRef<HTMLDivElement | null>(null);
  const [recent, setRecent] = useState<string[]>(() => (typeof window === "undefined" ? [] : readRecent()));
  const [tab, setTab] = useState(() => (recent.length ? "recent" : GROUPS[0].key));

  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (box.current?.contains(t) || ignore?.current?.contains(t)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      onClose();
    };
    document.addEventListener("pointerdown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [onClose, ignore]);

  const tabs = [...(recent.length ? [{ key: "recent", icon: "🕘", label: "Recent", list: recent }] : []), ...GROUPS];
  const current = tabs.find((t) => t.key === tab) ?? tabs[0];

  return (
    <div ref={box} className="absolute bottom-full left-2 right-2 z-20 mb-1 max-w-[20rem] overflow-hidden rounded-xl border border-line bg-surface shadow-pop sm:left-5" role="dialog" aria-label="Emoji">
      <div className="flex items-center gap-0.5 border-b border-line px-1.5 py-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setTab(t.key)}
            title={t.label}
            aria-label={t.label}
            aria-pressed={current.key === t.key}
            className={cn("grid h-8 w-8 place-items-center rounded-lg text-[17px] transition-colors", current.key === t.key ? "bg-canvas" : "opacity-60 hover:bg-canvas hover:opacity-100")}
          >
            {t.icon}
          </button>
        ))}
      </div>
      <p className="px-3 pb-0.5 pt-1.5 text-[11px] font-semibold uppercase tracking-wide text-ink-subtle">{current.label}</p>
      <div className="grid max-h-56 grid-cols-8 gap-0.5 overflow-y-auto px-1.5 pb-2">
        {current.list.map((e) => (
          <button
            key={e}
            type="button"
            onMouseDown={(ev) => ev.preventDefault()}
            onClick={() => {
              rememberEmoji(e);
              if (current.key !== "recent") setRecent(readRecent());
              onPick(e);
            }}
            className="grid aspect-square place-items-center rounded-lg text-[21px] leading-none hover:bg-canvas"
            aria-label={e}
          >
            {e}
          </button>
        ))}
      </div>
    </div>
  );
}

/** The composer's emoji button: a smiling face. */
export function IconSmile({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.9} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <circle cx="12" cy="12" r="9" />
      <path d="M8.5 14.5a4 4 0 0 0 7 0" />
      <path d="M9 9.5h.01M15 9.5h.01" strokeWidth={2.6} />
    </svg>
  );
}
