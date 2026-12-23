// Drawing helpers of the terminal UI. Text is clipped and wrapped while plain, then painted.

const COLOR = !process.env.NO_COLOR;

export const paint = (code: string, text: string) =>
  COLOR && text ? `\x1b[${code}m${text}\x1b[0m` : text;

export const bold = (t: string) => paint("1", t);

export const dim = (t: string) => paint("90", t);

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export const vlen = (s: string) => s.replace(ANSI, "").length;

export const pad = (s: string, width: number) =>
  s + " ".repeat(Math.max(0, width - vlen(s)));

export const clip = (s: string, width: number) =>
  s.length > width ? `${s.slice(0, Math.max(0, width - 1))}…` : s;

export const wrap = (line: string, width: number) =>
  line.match(new RegExp(`.{1,${Math.max(1, width)}}`, "g")) ?? [""];

export const clean = (s: string) =>
  s.replace(ANSI, "").replace(/[\x00-\x08\x0b-\x1f]/g, " ");

// A rounded panel with its title in the top border. Always exactly w columns by h rows.
export function box(
  title: string,
  rows: string[],
  w: number,
  h: number,
  color: string,
) {
  const head = clip(title, w - 6);
  const top =
    paint(color, "╭─ ") +
    bold(head) +
    paint(color, ` ${"─".repeat(Math.max(0, w - 5 - head.length))}╮`);
  const edge = paint(color, "│");
  const inner = Array.from({ length: h - 2 }, (_, i) => rows[i] ?? "");
  return [
    top,
    ...inner.map((row) => `${edge} ${pad(row, w - 4)} ${edge}`),
    paint(color, `╰${"─".repeat(w - 2)}╯`),
  ];
}
