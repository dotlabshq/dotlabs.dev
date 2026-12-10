// Renders the legal pages as PDF at build time, so the PDF never lags
// behind the page: site/terms.html -> site/terms.pdf, site/refunds.html ->
// site/refunds.pdf. driptab attaches these to order confirmations and records
// each file's sha256 as the version the buyer got, so the output is
// byte-reproducible: the same page always gives the same PDF.
//
// The pages use a small set of tags (h1, h2, h3, p, ul/li, a, b, br), and
// this script handles exactly those inside <main>. An unknown block tag stops
// the build rather than dropping text.

import { readFileSync, createWriteStream } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import PDFDocument from "pdfkit";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const site = join(root, "site");
const fonts = join(root, "scripts", "fonts");

const PAGES = [
  { html: "terms.html", pdf: "terms.pdf" },
  { html: "refunds.html", pdf: "refunds.pdf" },
];

// A fixed date keeps the file reproducible; the document's own date is the
// "Last updated" line in its text.
const FIXED_DATE = new Date(Date.UTC(2026, 0, 1));

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", rarr: "→", middot: "·", ndash: "–", mdash: "—" };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") return String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10));
    return ENTITIES[e] ?? m;
  });

// Inline content -> runs of { text, bold } with "\n" for <br>.
function inline(html) {
  const runs = [];
  let bold = 0;
  for (const tok of html.split(/(<[^>]+>)/)) {
    if (!tok) continue;
    if (tok[0] === "<") {
      const name = tok.match(/^<\/?\s*([a-z0-9]+)/i)?.[1]?.toLowerCase();
      const closing = tok[1] === "/";
      if (name === "b" || name === "strong") bold += closing ? -1 : 1;
      else if (name === "br") runs.push({ text: "\n", bold: bold > 0 });
      else if (name === "a" || name === "span" || name === "em" || name === "i") continue;
      else throw new Error(`unsupported inline tag ${tok}`);
      continue;
    }
    const text = decode(tok.replace(/\s+/g, " "));
    if (text) runs.push({ text, bold: bold > 0 });
  }
  // Trim spaces around line breaks and at the ends.
  for (let i = 0; i < runs.length; i++) {
    if (runs[i].text === "\n") {
      if (runs[i - 1]) runs[i - 1].text = runs[i - 1].text.replace(/ +$/, "");
      if (runs[i + 1]) runs[i + 1].text = runs[i + 1].text.replace(/^ +/, "");
    }
  }
  if (runs.length) {
    runs[0].text = runs[0].text.replace(/^ +/, "");
    runs[runs.length - 1].text = runs[runs.length - 1].text.replace(/ +$/, "");
  }
  return runs.filter((r) => r.text);
}

// <main> -> blocks of { type, runs } or { type: "ul", items }.
function blocks(html) {
  const main = html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  if (!main) throw new Error("no <main> element");
  const out = [];
  const re = /<(h1|h2|h3|p|ul)(\s[^>]*)?>([\s\S]*?)<\/\1>/gi;
  let last = 0;
  let m;
  while ((m = re.exec(main[1]))) {
    const gap = main[1].slice(last, m.index).trim();
    if (gap) throw new Error(`text outside a supported block: ${gap.slice(0, 80)}`);
    last = re.lastIndex;
    const type = m[1].toLowerCase();
    const cls = (m[2] || "").match(/class="([^"]*)"/)?.[1] || "";
    if (type === "ul") {
      const items = [...m[3].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((li) => inline(li[1]));
      out.push({ type, items });
    } else {
      out.push({ type: cls.includes("meta") ? "meta" : type, runs: inline(m[3]) });
    }
  }
  const tail = main[1].slice(last).trim();
  if (tail) throw new Error(`text outside a supported block: ${tail.slice(0, 80)}`);
  return out;
}

const STYLE = {
  h1: { size: 20, bold: true, before: 0, after: 6 },
  meta: { size: 9.5, color: "#555555", before: 0, after: 14 },
  h2: { size: 13, bold: true, before: 14, after: 5 },
  h3: { size: 11, bold: true, before: 10, after: 4 },
  p: { size: 10, before: 0, after: 7 },
};

// Writes runs as one paragraph. Adjacent runs of the same weight are merged
// first, since pdfkit wraps each continued run on its own and would
// otherwise break lines before punctuation. "\n" runs end a line.
// Ligatures are off so that copied text matches the page.
function writeRuns(doc, runs, { size, color = "#111111", bold = false }, opts = {}) {
  const lines = [[]];
  for (const r of runs) {
    if (r.text === "\n") { lines.push([]); continue; }
    const line = lines[lines.length - 1];
    const prev = line[line.length - 1];
    if (prev && prev.bold === r.bold) prev.text += r.text;
    else line.push({ ...r });
  }
  doc.fontSize(size).fillColor(color);
  for (const line of lines) {
    if (!line.length) continue;
    line.forEach((r, i) => {
      doc.font(bold || r.bold ? "bold" : "regular");
      doc.text(r.text, { ...opts, continued: i < line.length - 1, lineGap: 2, features: { liga: false, clig: false } });
    });
  }
}

function render(page) {
  const html = readFileSync(join(site, page.html), "utf8");
  const title = decode(html.match(/<title>([\s\S]*?)<\/title>/i)?.[1] ?? page.html).trim();
  const doc = new PDFDocument({
    size: "A4",
    margins: { top: 56, bottom: 56, left: 62, right: 62 },
    info: { Title: title, Author: "IXIR SOFTWARE SOLUTIONS SRL", Creator: "dotlabs.dev", Producer: "dotlabs.dev", CreationDate: FIXED_DATE, ModDate: FIXED_DATE },
    lang: "en",
  });
  doc.registerFont("regular", join(fonts, "SpaceGrotesk-Regular.ttf"));
  doc.registerFont("bold", join(fonts, "SpaceGrotesk-Bold.ttf"));

  // Header: wordmark and the page's address.
  doc.font("bold").fontSize(14).fillColor("#111111").text("dotlabs", { continued: true, features: { liga: false, clig: false } });
  doc.font("regular").fontSize(9.5).fillColor("#555555").text(`   https://dotlabs.dev/${page.html}`, { features: { liga: false, clig: false } });
  const y = doc.y + 6;
  doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y).lineWidth(0.5).strokeColor("#999999").stroke();
  doc.y = y + 16;

  for (const b of blocks(html)) {
    if (b.type === "ul") {
      const left = doc.page.margins.left;
      const width = doc.page.width - left - doc.page.margins.right - 16;
      for (const item of b.items) {
        if (doc.y > doc.page.height - doc.page.margins.bottom - 30) doc.addPage();
        const top = doc.y;
        doc.font("regular").fontSize(10).fillColor("#111111").text("•", left + 4, top, { lineBreak: false });
        doc.x = left + 16;
        doc.y = top;
        writeRuns(doc, item, STYLE.p, { width });
        doc.x = left;
        doc.y += 3;
      }
      doc.y += 4;
      continue;
    }
    const s = STYLE[b.type];
    if (s.before) doc.moveDown(s.before / 12);
    writeRuns(doc, b.runs, s);
    doc.y += s.after;
  }

  return new Promise((resolve, reject) => {
    const out = createWriteStream(join(site, page.pdf));
    out.on("finish", resolve).on("error", reject);
    doc.pipe(out);
    doc.end();
  });
}

for (const page of PAGES) {
  await render(page);
  console.log(`built site/${page.pdf}`);
}
