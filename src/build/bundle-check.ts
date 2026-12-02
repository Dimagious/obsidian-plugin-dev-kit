/**
 * The bundle has to run where the plugin claims to run.
 *
 * `manifest.json` says `isDesktopOnly: false`, and on a phone there is no
 * Node: no `process`, no `require`, no `__dirname`. Desktop Obsidian is
 * Electron and has all three, so a bundle that reaches for them works
 * perfectly on the machine it was built on and fails on every block on a
 * phone, which is exactly how one plugin release shipped. esbuild was told
 * `--platform=node`, so it took the `node` branch of the `yaml` package's
 * export map and bundled the build that reads `process.env`.
 *
 * Nothing in `src/` refers to any of this; it arrives through a dependency's
 * export conditions, which is why reading our own sources cannot catch it and
 * the built file has to be checked instead.
 */

import { builtinModules } from "node:module";

/** Each pattern is something that only exists under Node. */
const FORBIDDEN: readonly { readonly re: RegExp; readonly what: string }[] = [
    { re: /\bprocess\s*\.\s*(env|emitWarning|platform|version|cwd|argv)\b/, what: "a `process` reference" },
    { re: /require\(\s*["']node:/, what: "a `node:` builtin import" },
    { re: /\b__dirname\b|\b__filename\b/, what: "`__dirname` or `__filename`" },
];

/**
 * Minification renames the variable but keeps the property, so the property
 * names are what we look for. These come from the `yaml` Node build.
 */
const MARKERS: readonly string[] = ["LOG_TOKENS", "LOG_STREAM", "emitWarning"];

/** Returns one message per Node-only reference found in the bundle text; empty when the bundle is clean. */
export function findNodeOnlyReferences(code: string): string[] {
    const problems: string[] = [];
    for (const { re, what } of FORBIDDEN) {
        const hit = re.exec(code);
        if (hit) {
            problems.push(`${what}: ${JSON.stringify(hit[0])}`);
        }
    }
    for (const marker of MARKERS) {
        if (code.includes(marker)) {
            problems.push(`\`${marker}\`, which only the Node build of a dependency contains`);
        }
    }
    return problems;
}

/**
 * `import("fs")` stays a native dynamic import when esbuild bundles for the browser platform with the builtin
 * external, and Obsidian cannot load it, also on desktop: `Failed to fetch dynamically imported module: node:fs`,
 * `Failed to resolve module specifier 'fs'`. `require("fs")` works. So this check applies to desktop-only plugins
 * as well, unlike the Node-only check above.
 *
 * It matches the shape esbuild emits: `import(` directly followed by one string literal (esbuild normalizes quotes
 * to double, or backticks for a template, and drops the whitespace when minifying). The lookbehind skips a
 * property call (`x.import("fs")`), an identifier ending in `import`, and a string that starts right before the
 * word (esbuild prints a string holding double quotes with single quotes, so `'import("fs")'` is text, not code).
 * A text match cannot tell code from prose in general: a string or template literal that contains the exact text
 * `import("fs")` after a space is still reported, and so is a legal comment. A false positive blocks
 * a release, so only this shape is matched; a computed `import(name)` is not seen at all.
 */
const DYNAMIC_IMPORT = /(?<![\w$.'"`])import\s*\(\s*(?:\/\*[\s\S]*?\*\/\s*)*(["'`])([^"'`\\\s]+)\1\s*\)/g;

const isNodeSpecifier = (specifier: string): boolean =>
    specifier.startsWith("node:") || builtinModules.includes(specifier) || specifier === "electron" || specifier.startsWith("electron/");

/** Returns each distinct specifier that the bundle imports with a dynamic `import()` and that is a Node builtin or `electron`. */
export function findNodeDynamicImports(code: string): string[] {
    const found = new Set<string>();
    for (const match of code.matchAll(DYNAMIC_IMPORT)) {
        const specifier = match[2];
        if (specifier !== undefined && isNodeSpecifier(specifier)) {
            found.add(specifier);
        }
    }
    return [...found];
}

/** The fix, shared by `opdk build`, `opdk assert-bundle`, `opdk build --vault` and `opdk release check`. */
export const NODE_DYNAMIC_IMPORT_HINT =
    'A dynamic import() of a Node builtin fails in Obsidian, also on desktop: use require("fs") behind Platform.isDesktop (see docs/scanner.md).';

/** One line per specifier found, naming the import. */
export function nodeDynamicImportLines(specifiers: readonly string[]): string[] {
    return specifiers.map((specifier) => `- import(${JSON.stringify(specifier)})`);
}

/** The directory scanner's limits for "File is unusually packed": a bundle over 50 KB whose average line is over 20000 characters. */
export const PACKED_MIN_BYTES = 50_000;
export const PACKED_MAX_AVERAGE_LINE = 20_000;

/** Returns the average line length when the bundle trips the scanner's "unusually packed" rule, otherwise undefined. */
export function unusuallyPackedLineLength(code: string): number | undefined {
    if (Buffer.byteLength(code, "utf8") <= PACKED_MIN_BYTES) {
        return undefined;
    }
    const average = code.length / code.split("\n").length;
    // Compare the exact value; round only for the message.
    return average > PACKED_MAX_AVERAGE_LINE ? Math.round(average) : undefined;
}
