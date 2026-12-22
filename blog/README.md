# Blog posts

One Markdown file per post per language: `<slug>.en.md` and `<slug>.tr.md`. English is the
default; a post may exist in one language only. Files the post links to (images) go in
`<slug>/` and are served next to the post.

```yaml
---
title: "…"            # required
description: "…"      # required, also the OG and feed summary
date: 2026-12-29      # required, YYYY-MM-DD
author: "…"           # required
tags: [nomad, traefik]
canonical: "…"        # optional; defaults to the post's dotlabs.dev URL
image: "cover.png"    # optional; file in <slug>/ or a full URL; defaults to the site image
series: "How we build it"
episode: 1
status: draft         # drafts are left out of the build; remove the line to publish
---
```

The page prints the title, so a leading `# Title` line in the body is dropped. Links to clave
use `https://clave.one` (no www). `npm run build` writes `site/blog/`, `site/tr/blog/` and
`site/sitemap.xml`; they are not committed. Local check with drafts:

    BLOG_SRC=path/to/posts node scripts/build-blog.mjs --drafts
    cd site && python3 -m http.server 8000

A post goes live only with a page deploy, which needs the operator's yes.
