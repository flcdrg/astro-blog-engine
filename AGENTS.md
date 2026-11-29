# Instructions

This file provides guidance to agents when working with code in this repository.

This is a static blog (Dave's Daydreams) built with Astro v7, deployed to Cloudflare Pages.

Use `AGENTS.md` for repository-wide agent instructions. Never create `.github/copilot-instructions.md`. The scoped [content language](.github/instructions/content-language.instructions.md) and [page metadata](.github/instructions/page-description-frontmatter.instructions.md) instructions apply to the files they identify.

## Tooling

- Node: `>=24 <25` (see `package.json` engines). Use `package.json` as the node-version-file in CI.
- Package manager: pnpm only. Do not suggest npm/yarn commands.
- When diagnosing transitive dependency failures, inspect the lockfile, `pnpm why`, declared ranges and peer compatibility before adding an override in `pnpm-workspace.yaml`. Keep overrides narrowly scoped and compatible with their consumers, then run `pnpm build`.

## Commands

```bash
pnpm install
pnpm dev                    # local dev server (future-dated posts visible in dev, hidden in prod)
pnpm build                  # runs astro check then astro build; outputs to dist/
pnpm preview
pnpm run validate-frontmatter  # checks posts don't have unfilled template placeholders
pnpm lint                   # markdownlint-cli2 on markdown files
pnpm lint:fix
pnpm test                   # run Vitest
pnpm test scripts/social/providers.test.ts  # run a single test file
pnpm verify                 # run all Verify.Cli snapshot checks (verify:feed, verify:post, verify:index, verify:sitemap, verify:tags)
```

The `verify*` scripts require `dist/` to exist (run `pnpm build` first) and the `verify` (Verify.Cli) tool to be installed.
For social TypeScript changes, run the focused Vitest tests and `pnpm exec astro check` (or `pnpm build`); passing tests alone does not establish type correctness.

## Agent workflow guardrails

- Quote any path containing square brackets when using shell commands (for example `src/pages/[...slug].astro`, `src/pages/[year]/index.astro`, and `src/pages/tags/[tag].astro`), or temporarily disable globbing for that command.
- For metadata requests that span multiple pages or posts, do one scan-first pass and return a consolidated patch rather than a sequence of small per-page edits.
- For JSON-LD and rich-results troubleshooting, validate in this order: generated `dist/*.html`, live page HTML, then external validator output. Treat tool disagreement as non-blocking unless the generated markup differs.
- Keep the single JSON-LD script per page pattern. Prefer page-specific JSON-LD data passed into the layout over emitting multiple unrelated script blocks per page.
- For content or instruction-only changes, avoid commands that can mutate dependency state (`pnpm install`, upgrades, lockfile regeneration) unless explicitly requested. If unexpected dependency changes appear, stop immediately and ask how to proceed.
- After edits, run the smallest relevant verification set and report results: metadata-only (`pnpm run validate-frontmatter`), route/layout/head changes (`pnpm build`), snapshot-sensitive output (`pnpm verify` when requested).

## Architecture

### Content collection

- Blog posts live in `src/posts/<year>/YYYY-MM-DD-slug.md` (or `.mdx`).
- The collection loader (`src/content.config.ts`) strips the `YYYY-MM-DD-` date prefix (first 16 chars) from the filename and builds the post ID as `yyyy/MM/slug` using the `date` front matter field parsed with Luxon.
- `src/scripts/filters.ts` exports `onlyCurrent` — future-dated posts are excluded in production builds but shown in dev mode.
- Collection schema is in `src/content.config.ts`; import `z` from `astro/zod`, not `astro:content`.

### Build format and URLs

- `build.format` is set to `'file'` — pages render as `page.html`, not `page/index.html`. This must not be changed.
- Because of `build.format: 'file'`, `@astrojs/sitemap` hard-codes a stream-level replacement that strips trailing slashes from all `<loc>` values. A custom inline integration (`blog-post-processing` in `astro.config.ts`) post-processes `dist/sitemap-0.xml` after the build to restore the trailing slash on the root URL only.
- Canonical URLs are computed in `src/scripts/canonical.ts`: strips `.html` extension, maps `/index` → `/`.
- The `astroCanonical` integration validates every HTML page has a correct canonical tag at build time; the build fails if any are missing or wrong.

### Layouts and slots

- `src/layouts/BaseLayout.astro` — root layout; handles `<head>`, nav, footer, canonical link, and site-wide JSON-LD. The JSON-LD is an `@graph` containing an `Organization` (with `sameAs` social links) and a `WebSite` (with a `SearchAction` pointing at `/tags/{search_term_string}`).
- `src/layouts/MarkdownPostLayout.astro` — wraps blog post content; adds Disqus comments and post-specific JSON-LD: a `BlogPosting` plus one or more `BreadcrumbList` trails — a primary archive trail (`Archive → Year → Post`) and a secondary trail per tag (`Tags → Tag → Post`). Breadcrumb trails deliberately omit the site root.
- Posts render up to three related posts (by shared tags) and previous/next links. Both are computed in `src/pages/[...slug].astro` and only link to indexable posts (see `src/scripts/indexing.ts`).
- `BaseLayout` exposes a `site-title` slot (default: `<SiteTitle />`). Only `index.astro` overrides it.
- `BaseLayout` also exposes a `head` slot for extra `<head>` content.
- Google Analytics (gtag) is only injected when the resolved `Astro.site` host is `david.gardiner.net.au`, so preview deploys don't emit analytics.
- `public/_headers` sends `X-Robots-Tag: noindex` for `*.workers.dev` hosts (production and preview URLs).

### Sitemap (`astro.config.ts`)

- The `serialize` callback strips trailing slashes from all URLs and injects `lastmod`. Blog posts use the front matter `date` only; non-blog pages use the latest Git commit time of their route source and directly related non-post data files.
- Post files are resolved by reconstructing the file path from the URL pattern `/YYYY/MM/slug`.
- Site URL defaults to `https://david.gardiner.net.au`; overridden by `DEPLOY_PRIME_URL` env var.

### Dates

- Use Luxon for all date handling. Display relative to `Australia/Adelaide` timezone.
- `DateTime.fromISO(iso, { zone: "Australia/Adelaide" })`, format via `toLocaleString`.

### Diagrams

- Mermaid diagrams are supported via the `astro-mermaid` integration (`astro.config.ts`), configured with the `forest` theme, `autoTheme`, and the `logos`/`iconoir` icon packs (fetched from unpkg at build time).

### Social publishing

- Social announcements use the generated production manifest and a Node CLI in `scripts/social/`. Publication is opt-in and gated on a successful production deployment on `main` and a reviewed baseline.
- Provider-specific publishing uses a durable journal and records mappings back to the repository. See the automated announcements section of [README.md](README.md) for setup and recovery.
- Preserve durable journal boundaries around remote writes and propagate persistence failures. Recover uncertain submissions using the provider's reconciliation or manual recovery flow rather than blindly posting again.
- Wait for uploaded media to become ready before submitting a post, and fail closed on processing failure or timeout.

### Verification / snapshot testing

- `verified/` holds `.verified.*` snapshot files used by [Verify.Cli](https://github.com/VerifyTests/Verify) for regression testing in CI.
- Run locally with `pnpm verify` (after `pnpm build`). The scripts verify `dist/feed.xml`, `dist/index.html`, `dist/sitemap-0.xml`, and a specific post HTML file (`dist/2025/07/azure-pipeline-template-expression.html`); CI also verifies HTTP redirect traces.
- After making changes, run `pnpm build` followed by `pnpm verify` to check all snapshots; `pnpm verify` runs `pnpm verify:feed`, `pnpm verify:post`, `pnpm verify:index`, `pnpm verify:sitemap`, and `pnpm verify:tags`. For a focused check, use the relevant script after building.
- If a snapshot check fails, compare its `.received.*` file with the corresponding `.verified.*` file. Update the verified snapshot from the received file only when the difference is an expected result of the change; otherwise, fix the implementation. Rerun the failed verification command after accepting an expected snapshot change.
- Scrubbers in the `verify:*` scripts normalize hashed `/_astro/` asset names, `title="..."` attributes, the Astro generator version, and the `data-image-component` marker so snapshots stay stable across builds.
- To update a snapshot, copy the `.received.*` file over the corresponding `.verified.*` file.

## CI/CD

- **PR builds**: `pnpm build --devOutput` (includes future-dated posts).
- **Production builds**: `pnpm build` on push to `main`.
- Deployed to Cloudflare Pages via Wrangler (`wrangler deploy` for production, `wrangler versions upload` for PR previews).
- PR preview jobs also run `Test-HttpRedirects.ps1` and verify HTTP trace snapshots.
- Link checking uses lychee; Lighthouse CI runs on every build.
- CI caches Astro's default build/content cache at `node_modules/.astro`, keyed on dependency and Astro/TypeScript configuration files. `dist/` is generated build output uploaded as an artifact, not used as a build cache.

## Environment variables

- `DEPLOY_PRIME_URL` — overrides the site URL (used in Cloudflare preview deploys).
- Use `import.meta.env` in Astro components/pages. Do not use hyphens in shell variable names.

## Content schemas (Astro v7)

- Import `z` from `astro/zod` (not from `astro:content` or `astro:schema`).
- Post front matter fields: `date` (ISO datetime with offset, required), `title` (required), `draft` (optional bool, defaults `false`), `tags` (string array, defaults `["others"]`), `image` (optional, resolved via Astro's `image()` helper), `imageAlt`, `description`.
