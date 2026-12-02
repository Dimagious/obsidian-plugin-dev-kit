import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { CJS_FOOTER, DEFAULT_EXTERNAL, DEFAULT_LINE_LIMIT, resolveBuild, resolveVaultDir, toEsbuildOptions } from "./options.js";

describe("resolveBuild", () => {
    it("uses Dashy's release build as the defaults", () => {
        expect(resolveBuild(undefined)).toEqual({
            entry: "src/main.ts",
            outfile: "main.js",
            minify: true,
            lineLimit: 1000,
            target: "es2020",
            external: ["obsidian", "electron", "@codemirror/state", "@codemirror/view"],
            loader: { ".css": "text" },
            css: { entry: "src/styles/main.css", outfile: "styles.css" },
            mobileLoadCheck: true,
        });
    });

    it("runs the mobile load check unless build.mobileLoadCheck is false", () => {
        expect(resolveBuild({ mobileLoadCheck: false }).mobileLoadCheck).toBe(false);
        expect(resolveBuild({ mobileLoadCheck: true }).mobileLoadCheck).toBe(true);
    });

    it("treats an empty section like no section", () => {
        expect(resolveBuild({})).toEqual(resolveBuild(undefined));
    });

    it("adds extra externals to the defaults without duplicates", () => {
        const resolved = resolveBuild({ external: ["yaml", "obsidian"] });
        expect(resolved.external).toEqual([...DEFAULT_EXTERNAL, "yaml"]);
    });

    it("passes loaders, minify, target, entry and outfile through", () => {
        const resolved = resolveBuild({
            entry: "src/index.ts",
            outfile: "out.js",
            minify: false,
            target: "es2022",
            loader: { ".png": "dataurl" },
        });
        expect(resolved).toMatchObject({
            entry: "src/index.ts",
            outfile: "out.js",
            minify: false,
            target: "es2022",
            loader: { ".css": "text", ".png": "dataurl" },
        });
    });

    it("wraps lines at 1000 characters by default, takes a number and keeps false", () => {
        expect(DEFAULT_LINE_LIMIT).toBe(1000);
        expect(resolveBuild(undefined).lineLimit).toBe(1000);
        expect(resolveBuild({ lineLimit: 400 }).lineLimit).toBe(400);
        expect(resolveBuild({ lineLimit: false }).lineLimit).toBe(false);
    });

    it("fills css defaults key by key", () => {
        expect(resolveBuild({ css: { entry: "css/app.css" } }).css).toEqual({
            entry: "css/app.css",
            outfile: "styles.css",
        });
    });

    it("keeps css: false", () => {
        expect(resolveBuild({ css: false }).css).toBe(false);
    });

    it("accepts a root-level css entry with the default outfile (watch polls files, so no output loop)", () => {
        expect(resolveBuild({ css: { entry: "main.css" } }).css).toEqual({ entry: "main.css", outfile: "styles.css" });
    });

    it("starts the loaders with .css as text and lets build.loader merge over it", () => {
        expect(resolveBuild(undefined).loader).toEqual({ ".css": "text" });
        expect(resolveBuild({ loader: { ".png": "dataurl" } }).loader).toEqual({ ".css": "text", ".png": "dataurl" });
        expect(resolveBuild({ loader: { ".css": "css" } }).loader).toEqual({ ".css": "css" });
    });
});

describe("toEsbuildOptions", () => {
    const cwd = path.resolve("/plugin");

    it("fixes platform browser, format cjs and the footer, and resolves paths against cwd", () => {
        const options = toEsbuildOptions(resolveBuild(undefined), cwd, { kind: "release" });
        expect(options).toMatchObject({
            absWorkingDir: cwd,
            entryPoints: [path.join(cwd, "src/main.ts")],
            outfile: path.join(cwd, "main.js"),
            bundle: true,
            minify: true,
            platform: "browser",
            format: "cjs",
            target: "es2020",
            footer: { js: CJS_FOOTER },
            external: [...DEFAULT_EXTERNAL],
        });
    });

    it("honours minify: false in a release build", () => {
        expect(toEsbuildOptions(resolveBuild({ minify: false }), cwd, { kind: "release" }).minify).toBe(false);
    });

    it("writes an unminified main.js into the vault folder, even when minify is on", () => {
        const options = toEsbuildOptions(resolveBuild({ minify: true }), cwd, { kind: "vault", dir: "/vault/plugin" });
        expect(options.minify).toBe(false);
        expect(options.outfile).toBe(path.resolve("/vault/plugin/main.js"));
        expect(options.platform).toBe("browser");
    });

    it("passes lineLimit to esbuild in a release build and leaves it out when it is false", () => {
        expect(toEsbuildOptions(resolveBuild(undefined), cwd, { kind: "release" }).lineLimit).toBe(1000);
        expect(toEsbuildOptions(resolveBuild({ lineLimit: 250 }), cwd, { kind: "release" }).lineLimit).toBe(250);
        expect(toEsbuildOptions(resolveBuild({ lineLimit: false }), cwd, { kind: "release" })).not.toHaveProperty("lineLimit");
    });

    it("does not set lineLimit in a vault build, which is not minified", () => {
        expect(toEsbuildOptions(resolveBuild(undefined), cwd, { kind: "vault", dir: "/vault/plugin" })).not.toHaveProperty("lineLimit");
    });

    it("passes loaders to esbuild", () => {
        const options = toEsbuildOptions(resolveBuild({ loader: { ".png": "dataurl" } }), cwd, { kind: "release" });
        expect(options.loader).toEqual({ ".css": "text", ".png": "dataurl" });
    });
});

describe("resolveVaultDir", () => {
    it("prefers the flag", () => {
        expect(resolveVaultDir("/flag", { VAULT_PLUGIN: "/env" }, "x")).toEqual({ dir: "/flag", source: "flag" });
    });

    it("falls back to VAULT_PLUGIN", () => {
        expect(resolveVaultDir(undefined, { VAULT_PLUGIN: "/env" }, "x")).toEqual({ dir: "/env", source: "env" });
    });

    it.each([{}, { VAULT_PLUGIN: "" }])("fails with the plugin id in the example when nothing is set (%j)", (env) => {
        expect(() => resolveVaultDir(undefined, env, "my-plugin")).toThrow(
            /VAULT_PLUGIN="\/absolute\/path\/to\/vault\/\.obsidian\/plugins\/my-plugin"/,
        );
    });
});

describe("lineLimit in a real build", () => {
    let dir: string | undefined;
    afterEach(() => {
        if (dir !== undefined) {
            rmSync(dir, { recursive: true, force: true });
            dir = undefined;
        }
    });

    async function bundle(config: Parameters<typeof resolveBuild>[0]): Promise<string[]> {
        dir = mkdtempSync(path.join(tmpdir(), "opdk-linelimit-"));
        const body = Array.from({ length: 200 }, (_, index) => `export function f${String(index)}(a: number): number { return a * ${String(index)} + Math.sqrt(a); }`);
        writeFileSync(path.join(dir, "main.ts"), `${body.join("\n")}\nexport default class P {}\n`);
        const options = toEsbuildOptions(resolveBuild({ entry: "main.ts", ...config }), dir, { kind: "release" });
        await build({ ...options, logLevel: "silent" });
        return readFileSync(path.join(dir, "main.js"), "utf8").split("\n");
    }

    it("breaks a minified bundle into lines of about 1000 characters by default", async () => {
        const lines = await bundle({});
        expect(lines.length).toBeGreaterThan(10);
        // The limit is soft: esbuild breaks at the next token after it, and never inside the CommonJS
        // helper prologue, so a line may run over (1416 characters in this fixture).
        expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(1500);
    });

    it("honours a smaller number", async () => {
        const lines = await bundle({ lineLimit: 200 });
        expect(Math.max(...lines.map((line) => line.length))).toBeLessThan(200 + 500);
    });

    it("keeps the minified bundle on a single code line with lineLimit: false", async () => {
        const lines = await bundle({ lineLimit: false });
        // One line of code plus the footer line.
        expect(lines.filter((line) => line.length > 5000)).toHaveLength(1);
    });
});
