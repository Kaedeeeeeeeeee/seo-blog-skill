// Shared CLI argument helpers.

import { readdirSync, statSync, existsSync } from "node:fs";
import path from "node:path";

/** Parse a positive integer flag value; throw a readable error otherwise. */
export function parsePositiveInt(raw, flagName) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`${flagName} must be a positive integer, got '${raw}'`);
  }
  return n;
}

const WILDCARD = /[*?]/;

function globToRegExp(pattern) {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]")}$`);
}

/**
 * Expand file arguments that still contain a wildcard (e.g. a quoted
 * 'content/blog/ja/*.mdx' the shell did not expand). Only the last path
 * segment may contain wildcards. Non-wildcard args pass through unchanged.
 * Returns { files, unmatched } where unmatched lists patterns with no hits.
 */
export function expandFileArgs(args) {
  const files = [];
  const unmatched = [];
  for (const arg of args) {
    if (!WILDCARD.test(arg) || existsSync(arg)) {
      files.push(arg);
      continue;
    }
    const dir = path.dirname(arg);
    const base = path.basename(arg);
    if (WILDCARD.test(dir)) {
      throw new Error(`Wildcards are only supported in the file name, not in directories: ${arg}`);
    }
    const re = globToRegExp(base);
    let hits = [];
    if (existsSync(dir) && statSync(dir).isDirectory()) {
      hits = readdirSync(dir)
        .filter((name) => re.test(name))
        .sort()
        .map((name) => path.join(dir, name));
    }
    if (hits.length === 0) unmatched.push(arg);
    files.push(...hits);
  }
  return { files, unmatched };
}
