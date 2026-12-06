#!/usr/bin/env node
// qa-check: validate generated/edited MDX files for publication readiness.
//
// Checks:
//   - frontmatter required fields present
//   - no forbidden phrases (config.style.forbiddenPhrases)
//   - internal links resolve: /blog/{slug} must exist in the same locale,
//     either among the files passed in or already in {contentDir}/{locale}/
//   - content length in target range
//   - no SUBAGENT NOTES leftover
//   - status:draft removed
//
// Usage:
//   node scripts/production/qa-check.mjs [--config=path] <file> [<file>...]
//
// Exits 0 if all clean, 1 if any errors.

import { readFile } from "node:fs/promises";
import { existsSync, readdirSync } from "node:fs";
import { expandFileArgs } from "../lib/args.mjs";
import path from "node:path";
import { argv, exit } from "node:process";
import { loadConfig } from "../lib/config.mjs";
import { parse as fmParse, validate as fmValidate } from "../lib/frontmatter.mjs";
import {
  countContentChars,
  extractInternalLinks,
} from "../lib/markdown-utils.mjs";

function parseArgs(args) {
  const out = { config: null, files: [], strict: false };
  for (const a of args) {
    if (a.startsWith("--config=")) out.config = a.slice(9);
    else if (a === "--strict") out.strict = true;
    else if (a === "--help" || a === "-h") {
      printHelp();
      exit(0);
    } else out.files.push(a);
  }
  return out;
}

function printHelp() {
  console.log(`qa-check: validate MDX files for publication

Usage:
  qa-check [--config=path] [--strict] <file|glob> [...]

Exits 0 if all clean, 1 if any errors.

Options:
  --config=PATH  Path to seo-blog.config.json
  --strict       Treat warnings as errors
  --help, -h     Show this message
`);
}

function checkOne(filePath, body, data, config, slugIndex, projectRoot) {
  const issues = [];
  const warnings = [];

  // 1. frontmatter required fields
  const fmCheck = fmValidate(data, config.output.frontmatterFields);
  for (const e of fmCheck.errors) issues.push(`frontmatter: ${e}`);

  // 2. status:draft must NOT be present
  if (data.status === "draft") issues.push("frontmatter: status: 'draft' must be removed before publish");

  // 3. SUBAGENT NOTES leftover
  if (/SUBAGENT/.test(body)) issues.push("body: SUBAGENT NOTES comment block was not removed");

  // 4. forbidden phrases
  for (const phrase of config.style.forbiddenPhrases) {
    if (body.includes(phrase)) {
      issues.push(`body: forbidden phrase found: "${phrase}"`);
    }
  }

  // 5. internal link integrity
  const links = extractInternalLinks(body);
  for (const { href } of links) {
    // /blog/{slug} pattern
    const m = href.match(/^\/blog\/([a-z0-9-]+)/);
    if (m) {
      const slug = m[1];
      if (!slugIndex.has(localeOf(filePath, config, projectRoot), slug)) {
        issues.push(`body: broken internal link → /blog/${slug} (target file not found)`);
      }
    }
  }

  // 6. content length in range
  const chars = countContentChars(body);
  const [minLen, maxLen] = config.style.targetLength;
  if (chars < minLen) warnings.push(`length: ${chars} chars < target min ${minLen}`);
  if (chars > maxLen * 1.2) warnings.push(`length: ${chars} chars > target max ${maxLen} +20%`);

  return { issues, warnings, chars };
}

const POST_EXT = /\.(mdx?|markdown)$/;

/** Locale of a post: its parent directory when that is a configured locale,
 *  otherwise the default locale. */
function localeOf(filePath, config, projectRoot) {
  const parent = path.basename(path.dirname(path.resolve(filePath)));
  return config.site.locales.includes(parent) ? parent : config.site.defaultLocale;
}

/** Index slugs per locale from the files being checked plus every post that
 *  already exists under {contentDir}/{locale}/, so links to older posts are
 *  not reported as broken and a ja post cannot link to an en-only slug. */
function buildSlugIndex(files, config, projectRoot) {
  const byLocale = new Map(config.site.locales.map((l) => [l, new Set()]));
  const add = (locale, file) => {
    if (!byLocale.has(locale)) byLocale.set(locale, new Set());
    byLocale.get(locale).add(path.basename(file).replace(POST_EXT, ""));
  };
  for (const locale of config.site.locales) {
    const dir = path.join(projectRoot, config.site.contentDir, locale);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (POST_EXT.test(name)) add(locale, name);
  }
  for (const f of files) add(localeOf(f, config, projectRoot), f);
  return { has: (locale, slug) => byLocale.get(locale)?.has(slug) ?? false };
}

async function main() {
  const args = parseArgs(argv.slice(2));
  if (args.files.length === 0) {
    printHelp();
    exit(1);
  }

  const { config, projectRoot } = await loadConfig(args.config);
  const { files: expanded, unmatched } = expandFileArgs(args.files);
  // Unmatched patterns stay in the list so the loop reports them as errors.
  args.files = [...expanded, ...unmatched];
  const slugIndex = buildSlugIndex(args.files, config, projectRoot);

  let totalIssues = 0;
  let totalWarnings = 0;
  let okCount = 0;

  for (const filePath of args.files) {
    if (!existsSync(filePath)) {
      console.error(`⊘ not found: ${filePath}`);
      totalIssues++;
      continue;
    }
    const raw = await readFile(filePath, "utf8");
    const { data, content } = fmParse(raw);
    const { issues, warnings, chars } = checkOne(filePath, content, data, config, slugIndex, projectRoot);

    if (issues.length === 0 && warnings.length === 0) {
      okCount++;
      continue;
    }
    console.log(`${filePath} (${chars} chars)`);
    for (const i of issues) console.log(`  ✗ ${i}`);
    for (const w of warnings) console.log(`  ⚠ ${w}`);
    totalIssues += issues.length;
    totalWarnings += warnings.length;
  }

  console.log(
    `\n--- ${okCount}/${args.files.length} clean | ${totalIssues} errors | ${totalWarnings} warnings ---`,
  );

  if (totalIssues > 0) exit(1);
  if (args.strict && totalWarnings > 0) exit(1);
}

main().catch((e) => {
  console.error(`Error: ${e.message}`);
  exit(1);
});
