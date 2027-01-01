/**
 * Fail when `.env.example` or published setup docs name an environment variable that loadConfig
 * no longer parses. Non-configuration names need an annotation comment:
 * `documented-env: NAME`, `host-provided: NAME`, or `documented-symbol: NAME`.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { CHAINS, isEvmChain } from "@hyperion/protocol";

const ENV_NAME = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;
const ENV_ASSIGNMENT = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*=/g;
const BACKTICK_SPAN = /`([^`\n]+)`/g;
const ANNOTATION =
  /(?:documented-env|documented-symbol|host-provided)\s*:\s*([A-Z][A-Z0-9_]*(?:\s*,\s*[A-Z][A-Z0-9_]*)*)/g;
const HTML_COMMENT = /<!--([\s\S]*?)-->/g;
const HTML_COMMENT_BLOCK = /<!--[\s\S]*?-->/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

function lineAt(text, index) {
  return text.slice(0, index).split("\n").length;
}

function stripFencedCodeBlocks(text) {
  let fence = null;
  return text
    .split("\n")
    .map((line) => {
      const match = FENCE.exec(line);
      if (match !== null) {
        const marker = match[1] ?? "```";
        if (fence === null) {
          fence = marker;
        } else if (marker[0] === fence[0] && marker.length >= fence.length) {
          fence = null;
        }
        return "";
      }
      return fence === null ? line : "";
    })
    .join("\n");
}

function annotationNames(commentText) {
  const names = [];
  for (const match of commentText.matchAll(ANNOTATION)) {
    const list = match[1];
    if (list !== undefined) {
      for (const name of list.split(",")) names.push(name.trim());
    }
  }
  return names;
}

function envExampleDocs(content, file) {
  const occurrences = [];
  const annotations = [];
  content.split("\n").forEach((line, index) => {
    if (/^\s*#/.test(line)) {
      annotations.push(...annotationNames(line));
      return;
    }
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (match?.[1] !== undefined) {
      occurrences.push({ file, line: index + 1, name: match[1] });
    }
  });
  return { occurrences, annotations };
}

function markdownDocs(content, file) {
  const occurrences = [];
  const annotations = [];

  for (const comment of content.matchAll(HTML_COMMENT)) {
    const body = comment[1];
    if (body !== undefined) annotations.push(...annotationNames(body));
  }

  const withoutComments = content.replace(HTML_COMMENT_BLOCK, "");

  for (const match of withoutComments.matchAll(ENV_ASSIGNMENT)) {
    const name = match[1];
    if (name !== undefined) {
      occurrences.push({ file, line: lineAt(withoutComments, match.index), name });
    }
  }

  const prose = stripFencedCodeBlocks(withoutComments);
  for (const match of prose.matchAll(BACKTICK_SPAN)) {
    const span = match[1];
    if (span === undefined) continue;
    const trimmed = span.trim();
    if (ENV_NAME.test(trimmed)) {
      occurrences.push({ file, line: lineAt(prose, match.index), name: trimmed });
    }
  }

  return { occurrences, annotations };
}

function markdownFiles(root) {
  const files = ["README.md", ".github/CONTRIBUTING.md"];
  const docsDirectory = resolve(root, "docs");
  if (existsSync(docsDirectory)) {
    for (const name of readdirSync(docsDirectory).sort()) {
      if (name.endsWith(".md")) files.push(`docs/${name}`);
    }
  }
  return files;
}

function configEnvNames(root) {
  const source = readFileSync(resolve(root, "src/config/config.ts"), "utf8");
  const names = new Set();
  for (const match of source.matchAll(/name:\s*"([A-Z][A-Z0-9_]*)"/g)) {
    if (match[1] !== undefined) names.add(match[1]);
  }

  const templates = [
    ...source.matchAll(/name:\s*`([A-Z][A-Z0-9_]*)\$\{envSuffixFor\(chain\)\}`/g),
  ].map((match) => match[1]);

  const chainKeys = Object.keys(CHAINS);
  const evmSuffixes = chainKeys
    .filter((key) => isEvmChain(CHAINS[key]))
    .map((key) => key.toUpperCase().replaceAll("-", "_"));
  const destinationsMatch = /const DESTINATION_VERIFICATION_CHAINS[^=]*=\s*\[([\s\S]*?)\];/.exec(
    source,
  );
  const destinationSuffixes = [...(destinationsMatch?.[1] ?? "").matchAll(/"([a-z0-9-]+)"/g)].map(
    (match) => (match[1] ?? "").toUpperCase().replaceAll("-", "_"),
  );

  for (const template of templates) {
    if (template === undefined) continue;
    const suffixes = template.startsWith("EVM_DELIVERY_RPC_URLS_")
      ? destinationSuffixes
      : evmSuffixes;
    for (const suffix of suffixes) {
      if (suffix !== "") names.add(`${template}${suffix}`);
    }
  }
  return names;
}

/** Check docs under `root`; returns one issue per unknown name per file. */
export function checkDocumentedEnvNames(root) {
  const recognized = configEnvNames(root);
  const occurrences = [];
  const annotated = new Set();

  const envExamplePath = resolve(root, ".env.example");
  if (existsSync(envExamplePath)) {
    const parsed = envExampleDocs(readFileSync(envExamplePath, "utf8"), ".env.example");
    occurrences.push(...parsed.occurrences);
    for (const name of parsed.annotations) annotated.add(name);
  }

  for (const file of markdownFiles(root)) {
    const path = resolve(root, file);
    if (!existsSync(path)) continue;
    const parsed = markdownDocs(readFileSync(path, "utf8"), file);
    occurrences.push(...parsed.occurrences);
    for (const name of parsed.annotations) annotated.add(name);
  }

  const issues = [];
  const seen = new Set();
  for (const occurrence of occurrences) {
    if (recognized.has(occurrence.name) || annotated.has(occurrence.name)) continue;
    const key = `${occurrence.file}:${occurrence.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push(occurrence);
  }
  return issues;
}

export function runEnvDocsCli(root) {
  const issues = checkDocumentedEnvNames(root);
  if (issues.length === 0) {
    process.stdout.write("Documented environment names match the parsed configuration schema.\n");
    return 0;
  }
  const lines = issues.map(
    (issue) =>
      `${issue.file}:${String(issue.line)}: ${issue.name} is not a parsed config variable; remove it or annotate it as documented-env/host-provided`,
  );
  process.stderr.write(`${lines.join("\n")}\n`);
  return 1;
}

const invokedDirectly =
  process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);

if (invokedDirectly) {
  const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
  process.exitCode = runEnvDocsCli(root);
}
