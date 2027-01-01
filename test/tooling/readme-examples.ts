/**
 * Extracts the `curl` examples from Markdown, checks their flags and URLs, and replays them
 * against an in-process Fastify instance so stale paths or flags are reported by example name.
 */
import type { FastifyInstance } from "fastify";

export interface CurlExample {
  /** Stable, human-readable identifier: nearest heading, ordinal within it, and source line. */
  readonly name: string;
  readonly line: number;
  readonly command: string;
}

export interface ParsedCurl {
  readonly method: "GET" | "HEAD";
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly fail: boolean;
}

export interface ExampleIssue {
  readonly example: string;
  readonly problem: string;
}

const SHELL_FENCES = new Set(["", "bash", "sh", "shell", "console", "zsh"]);

/** Flags documented examples may use, with the number of values each consumes. */
const SUPPORTED_FLAGS: Readonly<Record<string, number>> = {
  "--fail": 0,
  "-f": 0,
  "--silent": 0,
  "-s": 0,
  "--show-error": 0,
  "-S": 0,
  "--include": 0,
  "-i": 0,
  "--head": 0,
  "-I": 0,
  "--location": 0,
  "-L": 0,
  "--header": 1,
  "-H": 1,
  "--request": 1,
  "-X": 1,
  "--max-time": 1,
  "-m": 1,
};

/** Return every `curl` invocation inside shell-like fenced code blocks, in document order. */
export function extractCurlExamples(markdown: string): CurlExample[] {
  const lines = markdown.split(/\r?\n/);
  const examples: CurlExample[] = [];
  let heading = "(document start)";
  let ordinal = 0;
  let fence: { readonly marker: string; readonly shell: boolean } | undefined;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    const fenceMatch = /^\s*(`{3,}|~{3,})\s*([\w-]*)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      if (fence === undefined) {
        fence = {
          marker,
          shell: SHELL_FENCES.has((fenceMatch[2] ?? "").toLowerCase()),
        };
        continue;
      }
      if (line.trim().startsWith(fence.marker) && line.trim().replace(/[`~]/g, "") === "") {
        fence = undefined;
        continue;
      }
    }
    if (fence === undefined) {
      const headingMatch = /^#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
      if (headingMatch) {
        heading = headingMatch[1] ?? heading;
        ordinal = 0;
      }
      continue;
    }
    if (!fence.shell) continue;

    const start = index;
    let command = line.trim().replace(/^\$\s+/, "");
    while (command.endsWith("\\") && index + 1 < lines.length) {
      index++;
      command = command.slice(0, -1).trimEnd() + " " + (lines[index] ?? "").trim();
    }
    if (!/^curl(\s|$)/.test(command)) continue;
    ordinal++;
    examples.push({
      name: `${heading} › curl #${ordinal} (README.md:${start + 1})`,
      line: start + 1,
      command,
    });
  }
  return examples;
}

/** Split a command into words, honouring single and double quotes. */
function shellWords(command: string): string[] {
  const pattern = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  return [...command.matchAll(pattern)].map((match) => {
    if (match[1] !== undefined) return match[1];
    if (match[2] !== undefined) return match[2].replace(/\\(.)/g, "$1");
    return match[3] ?? "";
  });
}

/** Parse a documented curl invocation, returning the problems instead of throwing. */
export function parseCurl(
  command: string,
  allowedOrigins: readonly string[],
): ParsedCurl | { readonly problems: string[] } {
  const words = shellWords(command);
  const problems: string[] = [];
  const headers: Record<string, string> = {};
  let method = "GET";
  let fail = false;
  let target: string | undefined;

  for (let index = 1; index < words.length; index++) {
    const word = words[index] ?? "";
    if (!word.startsWith("-")) {
      if (target === undefined) target = word;
      else problems.push(`unexpected extra argument "${word}"`);
      continue;
    }
    // Expand bundled short flags such as -sS or -fsS.
    const flags = /^-[A-Za-z]{2,}$/.test(word)
      ? word
          .slice(1)
          .split("")
          .map((c) => `-${c}`)
      : [word];
    for (const flag of flags) {
      const arity = SUPPORTED_FLAGS[flag];
      if (arity === undefined) {
        problems.push(`unsupported or stale flag "${flag}"`);
        continue;
      }
      if (flag === "--fail" || flag === "-f") fail = true;
      if (flag === "--head" || flag === "-I") method = "HEAD";
      if (arity === 0) continue;
      const value = words[++index];
      if (value === undefined) {
        problems.push(`flag "${flag}" is missing its value`);
        continue;
      }
      if (flag === "--request" || flag === "-X") method = value.toUpperCase();
      if (flag === "--header" || flag === "-H") {
        const separator = value.indexOf(":");
        if (separator <= 0) problems.push(`malformed header "${value}"`);
        else headers[value.slice(0, separator).trim()] = value.slice(separator + 1).trim();
      }
    }
  }

  if (method !== "GET" && method !== "HEAD")
    problems.push(`method ${method} is not a read-only API example`);
  if (target === undefined) {
    problems.push("no URL");
    return { problems };
  }
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    problems.push(`invalid URL "${target}"`);
    return { problems };
  }
  if (!allowedOrigins.includes(url.origin))
    problems.push(`stale origin ${url.origin}; expected one of ${allowedOrigins.join(", ")}`);
  if (problems.length > 0) return { problems };
  return { method: method as "GET" | "HEAD", url, headers, fail };
}

/** Replay every example against the fixture service and collect problems by example name. */
export async function verifyCurlExamples(
  examples: readonly CurlExample[],
  app: FastifyInstance,
  allowedOrigins: readonly string[],
): Promise<ExampleIssue[]> {
  const issues: ExampleIssue[] = [];
  for (const example of examples) {
    const parsed = parseCurl(example.command, allowedOrigins);
    if ("problems" in parsed) {
      for (const problem of parsed.problems) issues.push({ example: example.name, problem });
      continue;
    }
    const path = parsed.url.pathname + parsed.url.search;
    const response = await app.inject({
      method: parsed.method,
      url: path,
      headers: parsed.headers,
    });
    if (response.statusCode === 404)
      issues.push({ example: example.name, problem: `stale path ${path}: route not found` });
    else if (response.statusCode >= 400 && parsed.fail)
      issues.push({
        example: example.name,
        problem: `${path} returned HTTP ${response.statusCode}, so curl --fail would exit non-zero`,
      });
    else if (response.statusCode >= 500)
      issues.push({
        example: example.name,
        problem: `${path} returned HTTP ${response.statusCode}`,
      });
  }
  return issues;
}

export function formatIssues(issues: readonly ExampleIssue[]): string {
  return issues.map((issue) => `- ${issue.example}: ${issue.problem}`).join("\n");
}
