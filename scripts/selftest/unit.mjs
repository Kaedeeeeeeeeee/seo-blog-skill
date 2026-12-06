#!/usr/bin/env node
// Layer 2 unit test:
//   - synthetic CSV → 3 outlines created with valid frontmatter
//   - hand-crafted outline expanded by stub LLM (no real API)
//   - file with forbidden phrase → qa-check reports it
//   - 600-row CSV without flag → quality-gate hard-stops
//   - bad config → pre-flight catches it
//
// Avoids real LLM calls by using a stub provider.

import { spawnSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { writeFileSync, rmSync, mkdirSync, existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { exit } from "node:process";
import { fileURLToPath } from "node:url";
import { runQualityGate } from "../safety/quality-gate.mjs";
import { parseCsv, splitList } from "../lib/csv.mjs";
import { parse as fmParse, validate as fmValidate } from "../lib/frontmatter.mjs";
import {
  extractH2,
  extractInternalLinks,
  countContentChars,
  fillPlaceholders,
} from "../lib/markdown-utils.mjs";

const SKILL_DIR = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const CLI = path.join(SKILL_DIR, "scripts", "cli.mjs");
const TMP = path.join(SKILL_DIR, ".test-output", "unit");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function setupTmp() {
  if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });
  mkdirSync(TMP, { recursive: true });
  mkdirSync(path.join(TMP, "content/blog/en"), { recursive: true });
}

function writeConfig(overrides = {}) {
  const config = {
    site: { url: "https://test.example.com", contentDir: "content/blog", locales: ["en"], defaultLocale: "en" },
    output: { format: "mdx", frontmatterFields: { required: ["title", "description", "date", "tags"], optional: ["cover", "status"], stripOnPublish: ["status"] } },
    llm: { provider: "deepseek", model: "deepseek-v4-flash", apiKeyEnv: "STUB_KEY", temperature: 0.3 },
    style: { guidePath: "./style-guide.md", language: "English", forbiddenPhrases: ["AS AN AI"], targetLength: [50, 500] },
    templates: { default: "glossary", available: ["glossary", "comparison", "persona", "data-driven", "howto"] },
    safety: { warnAt: 100, hardStopAt: 500 },
    ...overrides,
  };
  writeFileSync(path.join(TMP, "seo-blog.config.json"), JSON.stringify(config, null, 2));
  writeFileSync(path.join(TMP, "style-guide.md"), "Be concise.\n");
  return config;
}

function run(args) {
  return spawnSync("node", [CLI, ...args], { encoding: "utf8", cwd: TMP });
}

// Pure unit: parseCsv + splitList
test("parseCsv handles quoted fields with commas", () => {
  const csv = `a,b,c\n"hello, world",foo,"bar;baz"\n`;
  const { records } = parseCsv(csv);
  if (records.length !== 1) throw new Error(`expected 1 record, got ${records.length}`);
  if (records[0].a !== "hello, world") throw new Error(`a was '${records[0].a}'`);
  if (records[0].c !== "bar;baz") throw new Error(`c was '${records[0].c}'`);
});

test("splitList splits semicolon-separated and trims", () => {
  const r = splitList("foo; bar ;baz");
  if (r.length !== 3) throw new Error(`expected 3, got ${r.length}`);
  if (r[1] !== "bar") throw new Error(`got '${r[1]}'`);
});

test("splitList handles empty", () => {
  if (splitList("").length !== 0) throw new Error("empty should give []");
  if (splitList(undefined).length !== 0) throw new Error("undefined should give []");
});

// Pure unit: markdown utils
test("extractH2 finds all H2 headings", () => {
  const body = "## Foo\n\nbody\n\n## Bar\n\nmore\n\n### Sub\n";
  const h2 = extractH2(body);
  if (h2.length !== 2) throw new Error(`expected 2, got ${h2.length}`);
  if (h2[0] !== "Foo") throw new Error(`first was '${h2[0]}'`);
});

test("extractInternalLinks finds /-prefixed links only", () => {
  const body = "see [foo](/blog/foo) and [bar](https://ext.com)";
  const links = extractInternalLinks(body);
  if (links.length !== 1) throw new Error(`expected 1, got ${links.length}`);
  if (links[0].href !== "/blog/foo") throw new Error(`got '${links[0].href}'`);
});

test("countContentChars strips code/tables/headings", () => {
  const body = "## Heading\n\nHello world.\n\n```\ncode block\n```\n\n| a | b |\n| - | - |\n";
  const n = countContentChars(body);
  // "Helloworld." → 11
  if (n < 5 || n > 20) throw new Error(`unexpected count ${n}`);
});

test("fillPlaceholders substitutes {{key}}", () => {
  const r = fillPlaceholders("Hi {{name}}, age {{age}}", { name: "Bob", age: 30 });
  if (r !== "Hi Bob, age 30") throw new Error(`got '${r}'`);
});

test("fillPlaceholders leaves unknown placeholders", () => {
  const r = fillPlaceholders("{{a}} {{b}}", { a: "x" });
  if (r !== "x {{b}}") throw new Error(`got '${r}'`);
});

// Pure unit: frontmatter validation
test("fmValidate detects missing required field", () => {
  const r = fmValidate({ title: "x" }, { required: ["title", "description"] });
  if (r.ok) throw new Error("expected fail");
  if (!r.errors.some((e) => /description/.test(e))) throw new Error("expected description error");
});

test("fmValidate passes when all required present", () => {
  const r = fmValidate({ title: "x", description: "y" }, { required: ["title", "description"] });
  if (!r.ok) throw new Error(`expected ok, errors: ${r.errors.join(",")}`);
});

// Quality gate (in-process, no spawn)
test("quality-gate < warnAt: free pass", () => {
  runQualityGate(50, { warnAt: 100, hardStopAt: 500 }, {});
});

test("quality-gate >= warnAt without ack: blocks", () => {
  let threw = false;
  try {
    runQualityGate(150, { warnAt: 100, hardStopAt: 500 }, {});
  } catch (e) {
    threw = true;
    if (!/acknowledge-scale/i.test(e.message)) throw new Error(`wrong message: ${e.message}`);
  }
  if (!threw) throw new Error("should have thrown");
});

test("quality-gate >= warnAt with ack: passes", () => {
  runQualityGate(150, { warnAt: 100, hardStopAt: 500 }, { acknowledgeScale: true });
});

test("quality-gate >= hardStopAt without audit: blocks", () => {
  let threw = false;
  try {
    runQualityGate(600, { warnAt: 100, hardStopAt: 500 }, { acknowledgeScale: true });
  } catch (e) {
    threw = true;
    if (!/i-have-audited/i.test(e.message)) throw new Error(`wrong message: ${e.message}`);
  }
  if (!threw) throw new Error("should have thrown");
});

test("quality-gate >= hardStopAt with audited but no report path: blocks", () => {
  let threw = false;
  try {
    runQualityGate(600, { warnAt: 100, hardStopAt: 500 }, { iHaveAudited: true });
  } catch (e) {
    threw = true;
    if (!/audit-report/i.test(e.message)) throw new Error(`wrong message: ${e.message}`);
  }
  if (!threw) throw new Error("should have thrown");
});

// Integration: CLI + new-outline
test("new-outline creates valid skeleton from synthetic CSV", () => {
  setupTmp();
  writeConfig();
  const csv = `slug,locale,title,description,tags,template,key_facts,internal_links
test-foo,en,"Test Foo","Foo description","Tag1;Tag2",glossary,"Fact A;Fact B;Fact C","other-slug"
test-bar,en,"Test Bar","Bar description","Tag1",comparison,"Fact X;Fact Y",
test-baz,en,"Test Baz","Baz description","Tag1;Tag2;Tag3",howto,"Step 1;Step 2","",
`;
  writeFileSync(path.join(TMP, "topics.csv"), csv);
  const r = run(["new", "--csv=topics.csv"]);
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr || r.stdout}`);

  for (const slug of ["test-foo", "test-bar", "test-baz"]) {
    const p = path.join(TMP, "content/blog/en", `${slug}.mdx`);
    if (!existsSync(p)) throw new Error(`${slug}.mdx not created`);
    const raw = readFileSync(p, "utf8");
    const { data, content } = fmParse(raw);
    if (data.title !== expectedTitle(slug)) throw new Error(`${slug}: title mismatch`);
    if (data.status !== "draft") throw new Error(`${slug}: status should be 'draft'`);
    if (!Array.isArray(data.tags) || data.tags.length === 0) throw new Error(`${slug}: tags missing`);
    if (extractH2(content).length < 2) throw new Error(`${slug}: not enough H2 sections`);
  }
});

function expectedTitle(slug) {
  return { "test-foo": "Test Foo", "test-bar": "Test Bar", "test-baz": "Test Baz" }[slug];
}

test("new-outline rejects CSV with empty key_facts", () => {
  setupTmp();
  writeConfig();
  const csv = `slug,locale,title,description,tags,template,key_facts,internal_links
bad,en,"Bad","desc","Tag",glossary,,
`;
  writeFileSync(path.join(TMP, "topics.csv"), csv);
  const r = run(["new", "--csv=topics.csv"]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/key_facts/.test(r.stderr + r.stdout)) throw new Error("expected key_facts error");
});

test("qa-check detects forbidden phrase", () => {
  setupTmp();
  writeConfig();
  const filePath = path.join(TMP, "content/blog/en/forbidden.mdx");
  writeFileSync(filePath, `---
title: Test
description: A test post
date: "2026-04-27"
tags: ["x"]
---

## Heading

Some prose. AS AN AI, I cannot help with this. (forbidden phrase!)
`);
  const r = run(["qa", filePath]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/AS AN AI/.test(r.stdout + r.stderr)) throw new Error("expected forbidden phrase report");
});

test("qa-check passes clean file", () => {
  setupTmp();
  writeConfig();
  const filePath = path.join(TMP, "content/blog/en/clean.mdx");
  writeFileSync(filePath, `---
title: Clean Post
description: A clean test post.
date: "2026-04-27"
tags: ["x", "y"]
---

## Heading One

Some prose here. Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua.

## Heading Two

More prose. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.
`);
  const r = run(["qa", filePath]);
  if (r.status !== 0) throw new Error(`expected exit 0, got ${r.status}: ${r.stdout}`);
});

test("qa-check detects status:draft leftover", () => {
  setupTmp();
  writeConfig();
  const filePath = path.join(TMP, "content/blog/en/draft.mdx");
  writeFileSync(filePath, `---
title: Test
description: A test post
date: "2026-04-27"
tags: ["x"]
status: draft
---

## H

prose.
`);
  const r = run(["qa", filePath]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/draft/.test(r.stdout + r.stderr)) throw new Error("expected draft error");
});

test("pre-flight catches missing API key", () => {
  setupTmp();
  writeConfig();
  // Don't set STUB_KEY in env
  const r = spawnSync("node", [CLI, "pre-flight"], { encoding: "utf8", cwd: TMP, env: { ...process.env, STUB_KEY: "" } });
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/API key/.test(r.stdout)) throw new Error("expected API key check");
});

// ---- expand / qa / init regressions (stub LLM server, no real API) ----

// The stub answers OpenAI-compatible chat/completions with whatever
// stubReply(userPrompt) returns: { content, finish_reason }.
let stubReply = () => ({ content: "", finish_reason: "stop" });
let stubCalls = 0;
const stub = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    stubCalls++;
    const user = JSON.parse(body).messages.find((m) => m.role === "user").content;
    const { content, finish_reason } = stubReply(user);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({
      choices: [{ message: { content }, finish_reason }],
      usage: { prompt_tokens: 10, completion_tokens: 20 },
    }));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const STUB_ENDPOINT = `http://127.0.0.1:${stub.address().port}/v1/chat/completions`;

function runAsync(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, ...args], { cwd: TMP, env: { ...process.env, STUB_KEY: "x", ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

function stubLlmConfig(extra = {}) {
  return { provider: "deepseek", model: "stub", endpoint: STUB_ENDPOINT, apiKeyEnv: "STUB_KEY", temperature: 0.3, ...extra };
}

const OUTLINE = `---
title: Stub Post
description: A stub post.
date: "2026-04-27"
tags: ["x"]
status: draft
---

## First Heading

- fact one

## Second Heading

- fact two
`;

const EXPANDED = `---
title: Stub Post
description: A stub post.
date: "2026-04-27"
tags: ["x"]
---

## First Heading

Fact one, written out as prose.

## Second Heading

Fact two, written out as prose.
`;

test("expand writes the LLM output for a draft and removes status", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  stubReply = () => ({ content: EXPANDED, finish_reason: "stop" });
  const r = await runAsync(["expand", f]);
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr || r.stdout}`);
  if (readFileSync(f, "utf8") !== EXPANDED) throw new Error("file not replaced with expanded output");
});

test("expand skips already-expanded files on re-run (no LLM call)", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/done.mdx");
  writeFileSync(f, EXPANDED);
  stubCalls = 0;
  const r = await runAsync(["expand", f]);
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr || r.stdout}`);
  if (stubCalls !== 0) throw new Error(`expected 0 LLM calls, got ${stubCalls}`);
  if (readFileSync(f, "utf8") !== EXPANDED) throw new Error("finished post was modified");
});

test("expand --force re-expands a finished post", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/done.mdx");
  writeFileSync(f, EXPANDED);
  stubCalls = 0;
  stubReply = () => ({ content: EXPANDED, finish_reason: "stop" });
  const r = await runAsync(["expand", "--force", f]);
  if (r.status !== 0 || stubCalls !== 1) throw new Error(`exit ${r.status}, calls ${stubCalls}`);
});

test("expand keeps the outline when the LLM output is truncated", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  stubReply = () => ({ content: EXPANDED.slice(0, 120), finish_reason: "length" });
  const r = await runAsync(["expand", f]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/cut off/.test(r.stdout + r.stderr)) throw new Error("expected truncation message");
  if (readFileSync(f, "utf8") !== OUTLINE) throw new Error("outline was overwritten");
});

test("expand keeps the outline when the output drops an H2", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  stubReply = () => ({ content: EXPANDED.replace("## Second Heading", "Second part"), finish_reason: "stop" });
  const r = await runAsync(["expand", f]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/Second Heading/.test(r.stdout + r.stderr)) throw new Error("expected missing-H2 message");
  if (readFileSync(f, "utf8") !== OUTLINE) throw new Error("outline was overwritten");
});

test("custom provider without pricing works (cost reported as $0)", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig({ provider: "my-gateway" }) });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  stubReply = () => ({ content: EXPANDED, finish_reason: "stop" });
  const r = await runAsync(["expand", f]);
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr || r.stdout}`);
  if (!/\$0\.0000 total/.test(r.stdout)) throw new Error(`expected $0 cost, got: ${r.stdout}`);
});

test("expand and qa accept a quoted glob", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  writeFileSync(path.join(TMP, "content/blog/en/a.mdx"), OUTLINE);
  writeFileSync(path.join(TMP, "content/blog/en/b.mdx"), OUTLINE);
  stubCalls = 0;
  stubReply = () => ({ content: EXPANDED, finish_reason: "stop" });
  const e = await runAsync(["expand", "content/blog/en/*.mdx"]);
  if (e.status !== 0 || stubCalls !== 2) throw new Error(`expand exit ${e.status}, calls ${stubCalls}: ${e.stderr}`);
  const q = await runAsync(["qa", "content/blog/en/*.mdx"]);
  if (q.status !== 0) throw new Error(`qa exit ${q.status}: ${q.stdout}`);
  if (!/2\/2 clean/.test(q.stdout)) throw new Error(`expected 2/2 clean: ${q.stdout}`);
});

test("expand handles the same draft passed twice in parallel once", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  stubCalls = 0;
  stubReply = () => ({ content: EXPANDED, finish_reason: "stop" });
  const r = await runAsync(["expand", "--concurrency=2", f, "content/blog/en/*.mdx"]);
  if (r.status !== 0) throw new Error(`exit ${r.status}: ${r.stderr || r.stdout}`);
  if (stubCalls !== 1) throw new Error(`expected 1 LLM call, got ${stubCalls}`);
  if (readFileSync(f, "utf8") !== EXPANDED) throw new Error("post not expanded");
  const leftovers = readdirSync(path.join(TMP, "content/blog/en")).filter((n) => n.endsWith(".expand-tmp"));
  if (leftovers.length) throw new Error(`temp files left behind: ${leftovers.join(", ")}`);
});

test("expand rejects a non-numeric --concurrency", async () => {
  setupTmp();
  writeConfig({ llm: stubLlmConfig() });
  const f = path.join(TMP, "content/blog/en/stub.mdx");
  writeFileSync(f, OUTLINE);
  const r = await runAsync(["expand", "--concurrency=four", f]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/positive integer/.test(r.stderr)) throw new Error(`expected error message, got: ${r.stderr}`);
});

const LINKING_POST = (target) => `---
title: Linker
description: Links to another post.
date: "2026-04-27"
tags: ["x"]
---

## Heading

See [the other post](/blog/${target}) for background on this topic and more examples.
`;

test("qa accepts links to existing posts that were not passed in", () => {
  setupTmp();
  writeConfig();
  writeFileSync(path.join(TMP, "content/blog/en/older-post.mdx"), EXPANDED);
  const f = path.join(TMP, "content/blog/en/linker.mdx");
  writeFileSync(f, LINKING_POST("older-post"));
  const r = run(["qa", f]);
  if (r.status !== 0) throw new Error(`expected exit 0, got ${r.status}: ${r.stdout}`);
});

test("qa flags a link to a slug that only exists in another locale", () => {
  setupTmp();
  writeConfig({ site: { url: "https://test.example.com", contentDir: "content/blog", locales: ["en", "ja"], defaultLocale: "en" } });
  mkdirSync(path.join(TMP, "content/blog/ja"), { recursive: true });
  writeFileSync(path.join(TMP, "content/blog/en/en-only.mdx"), EXPANDED);
  const f = path.join(TMP, "content/blog/ja/linker.mdx");
  writeFileSync(f, LINKING_POST("en-only"));
  const r = run(["qa", f]);
  if (r.status !== 1) throw new Error(`expected exit 1, got ${r.status}`);
  if (!/broken internal link/.test(r.stdout)) throw new Error(`expected broken link: ${r.stdout}`);
});

test("init --help prints usage and writes nothing", () => {
  setupTmp();
  const r = spawnSync("node", [CLI, "init", "--help"], { encoding: "utf8", cwd: TMP, input: "\n\n\n\n\n\n\n\n\n\n" });
  if (r.status !== 0) throw new Error(`exit ${r.status}`);
  if (!/Usage:/.test(r.stdout)) throw new Error(`expected usage text, got: ${r.stdout}`);
  for (const name of ["seo-blog.config.json", "style-guide.md", "topics.csv"]) {
    if (existsSync(path.join(TMP, name))) throw new Error(`${name} was written`);
  }
});

let passed = 0;
let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log(`✓ ${t.name}`);
    passed++;
  } catch (e) {
    console.log(`✗ ${t.name}\n    ${e.message}`);
    failed++;
  }
}

stub.close();
if (existsSync(TMP)) rmSync(TMP, { recursive: true, force: true });

console.log(`\n${passed}/${tests.length} passed`);
exit(failed === 0 ? 0 : 1);
