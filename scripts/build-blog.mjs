// Builds the dotlabs.dev blog from Markdown into site/.
//
//   blog/<slug>.en.md, blog/<slug>.tr.md   one file per post per language
//   blog/<slug>/                           optional files the post links to (images)
//
// Output (not committed, made on every page build):
//   site/blog/index.html, site/blog/<slug>/index.html, site/blog/feed.xml       English
//   site/tr/blog/index.html, site/tr/blog/<slug>/index.html, site/tr/blog/feed.xml  Turkish
//   site/sitemap.xml                                                             every page
//
// Front matter: title, description, date (YYYY-MM-DD) and author are required;
// tags, canonical, image, series, episode are optional. A post with
// `status: draft` is left out unless the build runs with --drafts.
// BLOG_SRC points the build at another folder of posts (for a local check).

import { readFileSync, writeFileSync, mkdirSync, readdirSync, rmSync, existsSync, cpSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Marked } from "marked";
import { parse as parseYaml } from "yaml";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = process.env.BLOG_SRC || join(root, "blog");
const site = join(root, "site");
const drafts = process.argv.includes("--drafts");

const BASE = "https://dotlabs.dev";
const DEFAULT_IMAGE = `${BASE}/assets/og-image.png`;
const UMAMI = '<script defer src="https://pulse.dotlabs.dev/p.js" data-website-id="12bcf635-8498-4c31-a4a7-a5a64edd2b0a" data-domains="dotlabs.dev" data-do-not-track="true"></script>';
const LANGS = ["en", "tr"];

const T = {
  en: {
    prefix: "/blog/", locale: "en_US", dateLocale: "en-GB",
    blogTitle: "dotlabs blog",
    lead: "Articles from the team that builds dotlabs: how the products work, and what we learn running them.",
    empty: "No posts yet.",
    feed: "Atom feed",
    other: "Türkçe oku", otherIndex: "Türkçe yazılar",
    episode: "episode",
    by: "by",
  },
  tr: {
    prefix: "/tr/blog/", locale: "tr_TR", dateLocale: "tr-TR",
    blogTitle: "dotlabs blog",
    lead: "dotlabs'ı geliştiren ekipten yazılar: ürünler nasıl çalışıyor ve onları çalıştırırken neler öğreniyoruz.",
    empty: "Henüz yazı yok.",
    feed: "Atom akışı",
    other: "Read in English", otherIndex: "English posts",
    episode: "bölüm",
    by: "yazan",
  },
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function fail(msg) {
  console.error(`build-blog: ${msg}`);
  process.exit(1);
}

function isoDate(v, file) {
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) fail(`${file}: date must be YYYY-MM-DD`);
  return s;
}

function slugify(text) {
  return text.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "section";
}

// --- read posts ---------------------------------------------------------

function readPosts() {
  if (!existsSync(src)) return [];
  const posts = [];
  for (const name of readdirSync(src).sort()) {
    const m = name.match(/^([a-z0-9][a-z0-9-]*)\.(en|tr)\.md$/);
    if (!m) {
      if (name.endsWith(".md") && name !== "README.md") fail(`${name}: name posts <slug>.en.md or <slug>.tr.md (slug: a-z, 0-9, -)`);
      continue;
    }
    const [, slug, lang] = m;
    const raw = readFileSync(join(src, name), "utf8");
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
    if (!fm) fail(`${name}: no front matter`);
    const meta = parseYaml(fm[1]) || {};
    for (const k of ["title", "description", "date", "author"]) if (!meta[k]) fail(`${name}: front matter needs ${k}`);
    if (meta.lang && meta.lang !== lang) fail(`${name}: lang ${meta.lang} does not match the file name`);
    if (meta.status === "draft" && !drafts) continue;
    // The page prints the title itself, so a leading "# Title" in the body is dropped.
    const body = fm[2].replace(/^\s*#\s+[^\n]*\n/, "");
    if (/www\.clave\.one/.test(body)) console.warn(`build-blog: ${name}: links to www.clave.one; use https://clave.one`);
    posts.push({
      slug, lang, file: name,
      title: String(meta.title), description: String(meta.description),
      date: isoDate(meta.date, name), author: String(meta.author),
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      canonical: meta.canonical ? String(meta.canonical) : null,
      image: meta.image ? String(meta.image) : null,
      series: meta.series ? String(meta.series) : null,
      episode: meta.episode ?? null,
      draft: meta.status === "draft",
      body,
    });
  }
  return posts;
}

// --- markdown -----------------------------------------------------------

function render(md) {
  const used = new Set();
  const marked = new Marked({ gfm: true });
  marked.use({
    renderer: {
      heading({ tokens, depth, text }) {
        const inner = this.parser.parseInline(tokens);
        if (depth === 1) depth = 2; // the page's only h1 is the title
        let id = slugify(text);
        while (used.has(id)) id += "-";
        used.add(id);
        return `<h${depth} id="${id}">${inner}</h${depth}>\n`;
      },
      link({ href, title, tokens }) {
        const inner = this.parser.parseInline(tokens);
        const ext = /^https?:\/\//.test(href) && !href.startsWith(BASE);
        return `<a href="${esc(href)}"${title ? ` title="${esc(title)}"` : ""}${ext ? ' rel="noopener"' : ""}>${inner}</a>`;
      },
    },
  });
  return marked.parse(md);
}

// --- pages --------------------------------------------------------------

const url = (lang, slug) => `${BASE}${T[lang].prefix}${slug ? `${slug}/` : ""}`;
const path = (lang, slug) => `${T[lang].prefix}${slug ? `${slug}/` : ""}`;

function fmtDate(iso, lang) {
  return new Intl.DateTimeFormat(T[lang].dateLocale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    .format(new Date(`${iso}T00:00:00Z`));
}

const LOGO = '<svg width="1em" height="1em" viewBox="0 0 200 200" aria-hidden="true"><polygon points="135,15 169,15 67,185 33,185" fill="#F2E8C8"></polygon><circle cx="53" cy="148" r="25" fill="#0B0B0B"></circle><circle cx="53" cy="148" r="20" fill="#FFB000"></circle></svg>';

function layout({ lang, title, description, canonical, alternates, og, feed, main }) {
  const alt = alternates.map(([hl, href]) => `<link rel="alternate" hreflang="${hl}" href="${href}">`).join("\n");
  const ogTags = Object.entries(og).map(([k, v]) =>
    `<meta ${k.startsWith("twitter:") ? "name" : "property"}="${k}" content="${esc(v)}">`).join("\n");
  return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="canonical" href="${canonical}">
${alt}
<link rel="alternate" type="application/atom+xml" title="${esc(T[lang].blogTitle)}" href="${feed}">
${ogTags}
<link rel="icon" href="/assets/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/assets/tokens.css">
<link rel="stylesheet" href="/assets/fonts/fonts.css">
<link rel="stylesheet" href="/pages.css">
<link rel="stylesheet" href="/blog.css">
${UMAMI}
</head>
<body>
<header class="top">
  <a class="brand" href="/index.html" aria-label="dotlabs home">${LOGO}dotlabs</a>
  <nav><a href="/index.html#products">products</a><a href="/pricing.html">pricing</a><a href="${path(lang)}" aria-current="page">blog</a><a href="/index.html#contact">contact</a></nav>
</header>
${main}
<footer>
  <div>dotlabs is a brand of IXIR SOFTWARE SOLUTIONS SRL · CUI 46828398<br>Șos. Mihai Bravu nr. 123-135, Bl. D11, Sc. B, Et. 1, Ap. 4, Sector 2, București, Romania</div>
  <nav><a href="/pricing.html">pricing</a><a href="${path(lang)}" aria-current="page">blog</a><a href="/terms.html">terms</a><a href="/privacy.html">privacy</a><a href="/refunds.html">refunds</a><a href="/index.html#contact">contact</a></nav>
</footer>
</body>
</html>
`;
}

function postPage(p, other) {
  const t = T[p.lang];
  const own = url(p.lang, p.slug);
  const alternates = [[p.lang, own]];
  if (other) alternates.push([other.lang, url(other.lang, other.slug)]);
  const en = p.lang === "en" ? p : other;
  alternates.push(["x-default", en ? url("en", en.slug) : own]);
  const image = p.image ? (p.image.startsWith("http") ? p.image : `${own}${p.image.replace(/^\.?\//, "")}`) : DEFAULT_IMAGE;
  const series = p.series ? `<p class="meta">${esc(p.series)}${p.episode != null ? ` · ${t.episode} ${esc(p.episode)}` : ""}</p>\n` : "";
  const sw = other ? ` · <a href="${path(other.lang, other.slug)}" hreflang="${other.lang}" lang="${other.lang}">${t.other}</a>` : "";
  const tags = p.tags.length ? `<p class="meta tags">${p.tags.map((x) => `#${esc(x)}`).join(" ")}</p>\n` : "";
  const main = `<main class="text post">
${p.draft ? '<p class="meta draft">DRAFT · local preview only</p>\n' : ""}${series}<h1>${esc(p.title)}</h1>
<p class="meta"><time datetime="${p.date}">${fmtDate(p.date, p.lang)}</time> · ${t.by} ${esc(p.author)}${sw}</p>
<article>
${p.html}</article>
${tags}<p class="meta"><a href="${path(p.lang)}">← ${t.blogTitle}</a></p>
</main>`;
  return layout({
    lang: p.lang,
    title: `${p.title} — dotlabs blog`,
    description: p.description,
    canonical: p.canonical || own,
    alternates,
    feed: `${path(p.lang)}feed.xml`,
    og: {
      "og:type": "article", "og:site_name": "dotlabs", "og:locale": t.locale,
      "og:title": p.title, "og:description": p.description, "og:url": own, "og:image": image,
      "article:published_time": p.date, "article:author": p.author,
      "twitter:card": "summary_large_image", "twitter:title": p.title,
      "twitter:description": p.description, "twitter:image": image,
    },
    main,
  });
}

function indexPage(lang, posts) {
  const t = T[lang];
  const other = lang === "en" ? "tr" : "en";
  const items = posts.length
    ? `<ol class="posts">\n${posts.map((p) => `<li><p class="meta"><time datetime="${p.date}">${fmtDate(p.date, lang)}</time>${p.series ? ` · ${esc(p.series)}` : ""}</p><h2><a href="${path(lang, p.slug)}">${esc(p.title)}</a></h2><p>${esc(p.description)}</p></li>`).join("\n")}\n</ol>`
    : `<p>${t.empty}</p>`;
  const main = `<main class="text blog-index">
<h1>Blog</h1>
<p class="lead">${t.lead}</p>
<p class="meta"><a href="${path(lang)}feed.xml">${t.feed}</a> · <a href="${path(other)}" hreflang="${other}" lang="${other}">${t.otherIndex}</a></p>
${items}
</main>`;
  return layout({
    lang,
    title: lang === "en" ? "Blog — dotlabs" : "Blog — dotlabs (Türkçe)",
    description: t.lead,
    canonical: url(lang),
    alternates: [["en", url("en")], ["tr", url("tr")], ["x-default", url("en")]],
    feed: `${path(lang)}feed.xml`,
    og: {
      "og:type": "website", "og:site_name": "dotlabs", "og:locale": t.locale,
      "og:title": t.blogTitle, "og:description": t.lead, "og:url": url(lang), "og:image": DEFAULT_IMAGE,
      "twitter:card": "summary_large_image", "twitter:title": t.blogTitle,
      "twitter:description": t.lead, "twitter:image": DEFAULT_IMAGE,
    },
    main,
  });
}

function feed(lang, posts) {
  const t = T[lang];
  const updated = posts.length ? `${posts[0].date}T00:00:00Z` : "2026-12-22T00:00:00Z";
  const entries = posts.map((p) => `  <entry>
    <id>${url(lang, p.slug)}</id>
    <title>${esc(p.title)}</title>
    <link rel="alternate" type="text/html" href="${url(lang, p.slug)}"/>
    <published>${p.date}T00:00:00Z</published>
    <updated>${p.date}T00:00:00Z</updated>
    <author><name>${esc(p.author)}</name></author>
    <summary>${esc(p.description)}</summary>
    <content type="html">${esc(p.html)}</content>
  </entry>`).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom" xml:lang="${lang}">
  <id>${url(lang)}</id>
  <title>${esc(t.blogTitle)}</title>
  <subtitle>${esc(t.lead)}</subtitle>
  <link rel="self" type="application/atom+xml" href="${url(lang)}feed.xml"/>
  <link rel="alternate" type="text/html" href="${url(lang)}"/>
  <updated>${updated}</updated>
${entries}
</feed>
`;
}

function sitemap(posts) {
  const pages = ["", "pricing.html", "terms.html", "privacy.html", "refunds.html"].map((p) => ({ loc: `${BASE}/${p}` }));
  for (const lang of LANGS) pages.push({ loc: url(lang) });
  for (const p of posts) pages.push({ loc: url(p.lang, p.slug), lastmod: p.date });
  return `<?xml version="1.0" encoding="utf-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${pages.map((p) => `  <url><loc>${p.loc}</loc>${p.lastmod ? `<lastmod>${p.lastmod}</lastmod>` : ""}</url>`).join("\n")}
</urlset>
`;
}

// --- build --------------------------------------------------------------

const posts = readPosts();
const seen = new Set();
for (const p of posts) {
  const key = `${p.slug}.${p.lang}`;
  if (seen.has(key)) fail(`duplicate post ${key}`);
  seen.add(key);
  p.html = render(p.body);
}
posts.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : a.slug.localeCompare(b.slug)));

for (const dir of [join(site, "blog"), join(site, "tr")]) rmSync(dir, { recursive: true, force: true });

for (const lang of LANGS) {
  const out = join(site, T[lang].prefix);
  const mine = posts.filter((p) => p.lang === lang);
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "index.html"), indexPage(lang, mine));
  writeFileSync(join(out, "feed.xml"), feed(lang, mine));
  for (const p of mine) {
    const other = posts.find((q) => q.slug === p.slug && q.lang !== lang) || null;
    const dir = join(out, p.slug);
    mkdirSync(dir, { recursive: true });
    const assets = join(src, p.slug);
    if (existsSync(assets) && statSync(assets).isDirectory()) cpSync(assets, dir, { recursive: true });
    writeFileSync(join(dir, "index.html"), postPage(p, other));
  }
}
writeFileSync(join(site, "sitemap.xml"), sitemap(posts));
console.log(`build-blog: ${posts.length} post file(s) → site/blog, site/tr/blog, site/sitemap.xml${drafts ? " (drafts included)" : ""}`);
