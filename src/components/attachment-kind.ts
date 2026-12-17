import type { TaskAttachment } from "@/lib/types";

export type Kind = "image" | "pdf" | "office" | "sheet" | "video" | "audio" | "html" | "text" | "other";
/** Spreadsheets shown as a grid in the browser (lib/spreadsheet): Excel 2007+ and CSV / TSV. */
const SHEET = /^(application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|text\/csv|text\/tab-separated-values)$/;
/** Word, Excel and PowerPoint: shown as the PDF Google makes of them (see lib/doc-preview). */
const OFFICE = /^application\/(vnd\.openxmlformats-officedocument\.(wordprocessingml\.document|spreadsheetml\.sheet|presentationml\.presentation)|msword|vnd\.ms-excel|vnd\.ms-powerpoint)$/;
export function kindOf(mime: string, name: string): Kind {
  if (/^image\/(png|jpeg|webp|gif)$/.test(mime)) return "image";
  if (mime === "application/pdf") return "pdf";
  if (SHEET.test(mime) || (/\.(csv|tsv)$/i.test(name) && mime.startsWith("text/"))) return "sheet";
  if (OFFICE.test(mime)) return "office";
  if (mime === "text/html") return "html";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime === "application/json" || /\.(md|log|txt|csv|json)$/i.test(name)) return "text";
  return "other";
}
const KIND_LABEL: Record<Kind, string> = { image: "image", pdf: "PDF", office: "document", sheet: "spreadsheet", video: "video", audio: "audio", html: "HTML report", text: "text", other: "file" };
export function fileLabel(a: TaskAttachment): string {
  const ext = a.file_name.split(".").pop()?.toUpperCase();
  if (/apk|aab|ipa/i.test(ext ?? "")) return `${ext} build`;
  if (/^(xlsx?|csv|tsv)$/i.test(ext ?? "")) return `${ext} spreadsheet`;
  if (/^pptx?$/i.test(ext ?? "")) return `${ext} presentation`;
  if (/^docx?$/i.test(ext ?? "")) return `${ext} document`;
  if (ext === "ZIP") return "archive";
  return KIND_LABEL[kindOf(a.mime, a.file_name)];
}
