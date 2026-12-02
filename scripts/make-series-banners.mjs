// Meeting-series banners (1200x400 PNG) in the panel's Graphite style. Add a series to `list`, run
// `node scripts/make-series-banners.mjs`, then upload the PNG in Meetings → Series → Banner.
import { createRequire } from "module";
import { writeFileSync, mkdirSync } from "fs";
import { fileURLToPath } from "url";
import { join } from "path";
const sharp = createRequire(import.meta.url)("sharp");

const OUT = fileURLToPath(new URL("../design/series-banners/", import.meta.url));
const W = 1200, H = 400;
const FONT = "'Segoe UI Variable Display','Segoe UI',Inter,Arial,sans-serif";

// Thin-line icons on a 24 grid (the panel's icon style).
const ICONS = {
  clock: `<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3.2 2"/>`,
  lock: `<rect x="5" y="10.5" width="14" height="10" rx="2.2"/><path d="M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7"/><path d="M12 14.6v2.4"/>`,
  users: `<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 19.5c.6-3.1 2.8-5 5.5-5s4.9 1.9 5.5 5"/><circle cx="16.6" cy="9.4" r="2.6"/><path d="M15.4 14.6c2.6-.2 4.6 1.5 5.1 4.4"/>`,
  phone: `<rect x="6.5" y="2.8" width="11" height="18.4" rx="2.6"/><path d="M10.5 5.6h3"/><path d="M11 18.2h2"/>`,
};

function banner({ glow, glow2, icon, name, caption, tag }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <linearGradient id="base" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#0d0e10"/><stop offset="1" stop-color="#18191c"/></linearGradient>
  <radialGradient id="g1" cx="0.82" cy="0.18" r="0.62"><stop offset="0" stop-color="${glow}" stop-opacity="0.62"/><stop offset="0.45" stop-color="${glow}" stop-opacity="0.18"/><stop offset="1" stop-color="${glow}" stop-opacity="0"/></radialGradient>
  <radialGradient id="g2" cx="0.55" cy="1.05" r="0.5"><stop offset="0" stop-color="${glow2}" stop-opacity="0.28"/><stop offset="1" stop-color="${glow2}" stop-opacity="0"/></radialGradient>
  <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0H0V40" fill="none" stroke="#ffffff" stroke-opacity="0.055" stroke-width="1"/></pattern>
  <radialGradient id="fade" cx="0.8" cy="0.4" r="0.7"><stop offset="0" stop-color="#fff" stop-opacity="1"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>
  <mask id="gm"><rect width="${W}" height="${H}" fill="url(#fade)"/></mask>
  <linearGradient id="tile" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.14"/><stop offset="1" stop-color="#ffffff" stop-opacity="0.04"/></linearGradient>
  <linearGradient id="edge" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff" stop-opacity="0.35"/><stop offset="1" stop-color="#ffffff" stop-opacity="0.06"/></linearGradient>
</defs>
<rect width="${W}" height="${H}" fill="url(#base)"/>
<rect width="${W}" height="${H}" fill="url(#g1)"/>
<rect width="${W}" height="${H}" fill="url(#g2)"/>
<rect width="${W}" height="${H}" fill="url(#grid)" mask="url(#gm)"/>
<!-- the icon tile -->
<g transform="translate(860 80)">
  <rect width="240" height="240" rx="56" fill="url(#tile)" stroke="url(#edge)" stroke-width="2"/>
  <g transform="translate(36 36) scale(7)" fill="none" stroke="#ffffff" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round">${ICONS[icon]}</g>
</g>
<!-- name -->
<g font-family="${FONT}">
  <rect x="80" y="104" width="${tag.length * 11.2 + 46}" height="36" rx="18" fill="#ffffff" fill-opacity="0.08" stroke="#ffffff" stroke-opacity="0.14"/>
  <circle cx="100" cy="122" r="5.5" fill="${glow}"/>
  <text x="114" y="128.5" font-size="18" font-weight="600" fill="#ffffff" fill-opacity="0.82">${tag}</text>
  <text x="78" y="226" font-size="68" font-weight="700" fill="#ffffff" letter-spacing="-1.6">${name}</text>
  <text x="80" y="274" font-size="26" font-weight="400" fill="#ffffff" fill-opacity="0.58">${caption}</text>
</g>
</svg>`;
}

const list = [
  { id: "factotime-internal", glow: "#10b981", glow2: "#059669", icon: "clock", name: "factoTime", caption: "Internal meeting", tag: "Internal" },
  { id: "inout-factohr-admin-internal", glow: "#f59e0b", glow2: "#d97706", icon: "lock", name: "InOut × factoHR Admin", caption: "Internal meeting", tag: "Internal" },
  { id: "inout-factohr-admin", glow: "#a8a29e", glow2: "#78716c", icon: "users", name: "InOut × factoHR Admin", caption: "Admin meeting", tag: "Weekly · Thursday" },
  { id: "mobile-apps-weekly", glow: "#3b82f6", glow2: "#2563eb", icon: "phone", name: "Mobile Apps", caption: "Weekly meeting", tag: "Weekly" },
];
for (const b of list) {
  const svg = banner(b);

  const png = await sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, b.id + ".png"), png);
  console.log(b.id, png.length);
}
