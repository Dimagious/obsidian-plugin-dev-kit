import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { findNodeDynamicImports, findNodeOnlyReferences, NODE_DYNAMIC_IMPORT_HINT, nodeDynamicImportLines, unusuallyPackedLineLength } from "./bundle-check.js";

describe("unusuallyPackedLineLength", () => {
    it("flags a big bundle on one line and reports the average", () => {
        expect(unusuallyPackedLineLength("a".repeat(60_000))).toBe(60_000);
    });

    it("passes a big bundle wrapped into short lines", () => {
        expect(unusuallyPackedLineLength(`${"a".repeat(999)}\n`.repeat(100))).toBeUndefined();
    });

    it("passes a small bundle on one line and the exact 50 KB boundary", () => {
        expect(unusuallyPackedLineLength("a".repeat(49_999))).toBeUndefined();
        expect(unusuallyPackedLineLength("a".repeat(50_000))).toBeUndefined();
    });

    it("does not flag an average of exactly 20000 but flags just above it", () => {
        // 3 lines of split("\n") and 60000 characters including the two newlines.
        const exact = ["a".repeat(19_999), "a".repeat(19_999), "a".repeat(20_000)].join("\n");
        expect(exact.length / exact.split("\n").length).toBe(20_000);
        expect(unusuallyPackedLineLength(exact)).toBeUndefined();
        // 60001 / 3 = 20000.33 rounds to 20000 but is above the limit, so the unrounded value decides.
        expect(unusuallyPackedLineLength(`${exact}a`)).toBe(20_000);
    });
});

describe("findNodeOnlyReferences", () => {
    it("passes browser-safe code", () => {
        const code = 'class A{run(){return document.title+"process"+Math.max(1,2)}}module.exports=A;';
        expect(findNodeOnlyReferences(code)).toEqual([]);
    });

    it("passes an empty bundle", () => {
        expect(findNodeOnlyReferences("")).toEqual([]);
    });

    it.each(["env", "emitWarning", "platform", "version", "cwd", "argv"])("flags process.%s", (property) => {
        const problems = findNodeOnlyReferences(`var x=process.${property};`);
        expect(problems).toContain(`a \`process\` reference: ${JSON.stringify(`process.${property}`)}`);
    });

    it("flags process with whitespace around the dot", () => {
        expect(findNodeOnlyReferences("process . env.X")).toHaveLength(1);
    });

    it("does not flag a word that merely ends in process", () => {
        expect(findNodeOnlyReferences("var x=preprocess.env;")).toEqual([]);
    });

    it.each(['require("node:fs")', "require('node:path')", 'require( "node:os")'])("flags %s", (call) => {
        const problems = findNodeOnlyReferences(call);
        expect(problems).toHaveLength(1);
        expect(problems[0]).toContain("a `node:` builtin import");
    });

    it("does not flag require of a non-node: module", () => {
        expect(findNodeOnlyReferences('require("obsidian")')).toEqual([]);
    });

    it.each(["__dirname", "__filename"])("flags %s", (name) => {
        expect(findNodeOnlyReferences(`path.join(${name},"x")`)).toEqual([
            `\`__dirname\` or \`__filename\`: ${JSON.stringify(name)}`,
        ]);
    });

    it.each(["LOG_TOKENS", "LOG_STREAM", "emitWarning"])("flags the dependency marker %s even when minified", (marker) => {
        const problems = findNodeOnlyReferences(`a.${marker}=1`);
        expect(problems).toContain(`\`${marker}\`, which only the Node build of a dependency contains`);
    });

    it("reports every problem, not only the first", () => {
        const problems = findNodeOnlyReferences('process.env.LOG_TOKENS;require("node:fs");__dirname');
        expect(problems).toHaveLength(4);
    });
});

describe("findNodeDynamicImports", () => {
    it.each([
        ['import("node:fs")', "node:fs"],
        ['import("fs")', "fs"],
        ['import("fs/promises")', "fs/promises"],
        ['import("node:fs/promises")', "node:fs/promises"],
        ['import("path")', "path"],
        ['import("child_process")', "child_process"],
        ['import("node:sqlite")', "node:sqlite"],
        ['import("electron")', "electron"],
        ['import("electron/renderer")', "electron/renderer"],
        ["import('fs')", "fs"],
        ["import(`fs`)", "fs"],
        ['import ( "fs" )', "fs"],
        ['const a=await import("fs");', "fs"],
        ['Promise.resolve().then(()=>import("os"))', "os"],
        ['x=()=>{return import("os")}', "os"],
    ])("flags %s", (code, specifier) => {
        expect(findNodeDynamicImports(code)).toEqual([specifier]);
    });

    it("names every distinct import once, in order of appearance", () => {
        expect(findNodeDynamicImports('a=import("fs");b=import("os");c=import("fs");')).toEqual(["fs", "os"]);
    });

    it.each([
        ['import("./x.js")'],
        ['import("../fs")'],
        ['import("fsx")'],
        ['import("my-fs")'],
        ['import("electronic")'],
        ['import("obsidian")'],
        ["import(name)"],
        ["import(`./${name}`)"],
        ['import("fs" + x)'],
        ['require("fs")'],
        ['import fs from "fs"'],
        ['x.import("fs")'],
        ['myimport("fs")'],
        ['$import("fs")'],
        ["var s='import(\"fs\")';"],
        ['var s="import(\\"fs\\")";'],
        [""],
    ])("does not flag %s", (code) => {
        expect(findNodeDynamicImports(code)).toEqual([]);
    });

    it("matches what esbuild really writes, minified and not", async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "opdk-dynamic-import-"));
        try {
            writeFileSync(
                path.join(dir, "main.ts"),
                'export async function f(n: string): Promise<unknown[]> {\n  return [await import( "node:fs" ), await import(\'fs/promises\'), await import(`electron`), await import("obsidian"), await import(n), \'import("os")\', await import(/* webpackIgnore: true */ "path")];\n}\n',
            );
            for (const minify of [true, false]) {
                const result = await build({
                    entryPoints: [path.join(dir, "main.ts")],
                    bundle: true,
                    write: false,
                    platform: "browser",
                    format: "cjs",
                    minify,
                    external: ["node:fs", "fs/promises", "electron", "obsidian", "path"],
                    logLevel: "silent",
                });
                const code = result.outputFiles[0]?.text ?? "";
                expect(code, `minify ${String(minify)}`).toContain('import("node:fs")');
                expect(findNodeDynamicImports(code), `minify ${String(minify)}`).toEqual(["node:fs", "fs/promises", "electron", "path"]);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it("documents a limit: prose with the exact call after a space inside a string is flagged", () => {
        expect(findNodeDynamicImports("var s=`use import(\"fs\") here`;")).toEqual(["fs"]);
        expect(findNodeDynamicImports("var s='use import(\"fs\") here';")).toEqual(["fs"]);
    });
});

describe("nodeDynamicImportLines", () => {
    it("names each import", () => {
        expect(nodeDynamicImportLines(["fs", "node:os"])).toEqual(['- import("fs")', '- import("node:os")']);
    });

    it("carries the fix in the hint", () => {
        expect(NODE_DYNAMIC_IMPORT_HINT).toBe('A dynamic import() of a Node builtin fails in Obsidian, also on desktop: use require("fs") behind Platform.isDesktop (see docs/scanner.md).');
    });
});
