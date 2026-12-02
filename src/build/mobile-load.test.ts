import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import { afterEach, describe, expect, it } from "vitest";
import { createMobileContext, createStandIn, loadOnMobile, type MobileLoadResult } from "./mobile-load.js";

/** What esbuild emits for a plugin: browser platform, cjs, obsidian and the CodeMirror packages external. */
function bundle(source: string): string {
    const result = buildSync({
        stdin: { contents: source, resolveDir: process.cwd(), loader: "ts" },
        bundle: true,
        write: false,
        platform: "browser",
        format: "cjs",
        external: ["obsidian", "electron", "fs", "@codemirror/state", "@codemirror/view", "@lezer/common"],
        logLevel: "silent",
    });
    return result.outputFiles[0]?.text ?? "";
}

const failure = (result: MobileLoadResult): string => (result.ok ? "" : result.error);

describe("loadOnMobile: what fails", () => {
    it("fails on Buffer at the top level and names the missing global", async () => {
        const result = await loadOnMobile("const data = Buffer.from('x');");
        expect(result).toEqual({ ok: false, error: "ReferenceError: Buffer is not defined" });
    });

    it("fails on process at the top level", async () => {
        expect(failure(await loadOnMobile("module.exports = process.env.HOME;"))).toBe("ReferenceError: process is not defined");
    });

    it("fails on require('fs').readFileSync at the top level, with and without the node: prefix", async () => {
        expect(failure(await loadOnMobile("require('fs').readFileSync('a');"))).toContain("Cannot read properties of undefined (reading 'readFileSync')");
        expect(failure(await loadOnMobile("require('node:fs').readFileSync('a');"))).toContain("reading 'readFileSync'");
        expect(failure(await loadOnMobile("require('fs/promises').readFile('a');"))).toContain("reading 'readFile'");
        expect(failure(await loadOnMobile("require('electron').ipcRenderer.on('a');"))).toContain("reading 'ipcRenderer'");
    });

    it.each(["global", "__dirname", "__filename"])("fails on %s: it does not exist on a phone", async (name) => {
        expect(failure(await loadOnMobile(`void ${name}.length;`))).toBe(`ReferenceError: ${name} is not defined`);
    });

    it("fails on a bundle that throws its own error and keeps the message", async () => {
        expect(failure(await loadOnMobile("throw new TypeError('no way');"))).toBe("TypeError: no way");
    });

    it("reports a thrown string and a syntax error instead of crashing", async () => {
        expect(failure(await loadOnMobile("throw 'plain';"))).toBe("plain");
        expect(failure(await loadOnMobile("function ("))).toContain("SyntaxError");
    });

    it("stops a top level that never ends", async () => {
        expect(failure(await loadOnMobile("for (;;) {}", { timeoutMs: 50 }))).toContain("timed out");
    });

    it("fails for a real esbuild bundle that reads Buffer at the top level", async () => {
        const code = bundle("export const size = Buffer.byteLength('abc');");
        expect(failure(await loadOnMobile(code))).toBe("ReferenceError: Buffer is not defined");
    });

    it("fails for a real esbuild bundle that requires fs at the top level", async () => {
        const code = bundle("import { readFileSync } from 'fs'; export const text = readFileSync('a', 'utf8');");
        expect(failure(await loadOnMobile(code))).toContain("Cannot read properties of undefined (reading 'readFileSync')");
    });
});

/**
 * Runs `loadOnMobile` in a child process, so a missing timeout fails this test instead of hanging the whole run.
 * The module is bundled to a temp folder first: the child cannot load TypeScript.
 */
const tempDirs: string[] = [];
afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

function loadInChild(code: string, timeoutMs: number): { readonly status: number | null; readonly stdout: string; readonly stderr: string } {
    const dir = mkdtempSync(path.join(tmpdir(), "opdk-mobile-load-"));
    tempDirs.push(dir);
    buildSync({
        entryPoints: [fileURLToPath(new URL("./mobile-load.ts", import.meta.url))],
        outfile: path.join(dir, "mobile-load.mjs"),
        bundle: true,
        platform: "node",
        format: "esm",
        logLevel: "silent",
    });
    writeFileSync(
        path.join(dir, "run.mjs"),
        `import { loadOnMobile } from "./mobile-load.mjs";\nconsole.log(JSON.stringify(await loadOnMobile(${JSON.stringify(code)}, { timeoutMs: ${String(timeoutMs)} })));\n`,
    );
    const child = spawnSync(process.execPath, [path.join(dir, "run.mjs")], { encoding: "utf8", timeout: 20_000 });
    return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

describe("loadOnMobile: promises of the top level", () => {
    it("runs promise callbacks inside the context, so a Node global in one fails the load", async () => {
        const result = await loadOnMobile("Promise.resolve().then(() => { Buffer.from('x'); });");
        expect(result).toEqual({ ok: true, warnings: ["ReferenceError: Buffer is not defined"] });
    });

    it("reports a promise rejection as a warning, not a failure, and does not crash the host", async () => {
        const result = await loadOnMobile("globalThis.ready = (async () => Buffer.from('x'))();");
        expect(result).toEqual({ ok: true, warnings: ["ReferenceError: Buffer is not defined"] });
    });

    it("reports a rejection with a thrown value that is not an error", async () => {
        expect(await loadOnMobile("Promise.reject('plain');")).toEqual({ ok: true, warnings: ["plain"] });
    });

    it("reports every rejected promise", async () => {
        const result = await loadOnMobile("Promise.reject(new Error('a')); Promise.reject(new TypeError('b'));");
        expect(result).toEqual({ ok: true, warnings: ["Error: a", "TypeError: b"] });
    });

    it("has no warning for a rejection that the bundle handles", async () => {
        expect(await loadOnMobile("Promise.reject(new Error('a')).catch(() => {}); (async () => { try { await Promise.reject(1); } catch {} })();")).toEqual({ ok: true });
    });

    it("still fails on a synchronous throw, and leaves no rejection listener behind", async () => {
        const before = process.listeners("unhandledRejection");
        expect(failure(await loadOnMobile("Promise.reject(new Error('late')); throw new Error('now');"))).toBe("Error: now");
        expect(process.listeners("unhandledRejection")).toEqual(before);
    });

    it("hands the listeners it moved aside back, in order", async () => {
        const first = (): void => undefined;
        const second = (): void => undefined;
        const before = process.listeners("unhandledRejection");
        process.removeAllListeners("unhandledRejection");
        process.on("unhandledRejection", first);
        process.on("unhandledRejection", second);
        try {
            await loadOnMobile("Promise.reject(new Error('a'));");
            expect(process.listeners("unhandledRejection")).toEqual([first, second]);
        } finally {
            process.removeAllListeners("unhandledRejection");
            for (const listener of before) {
                process.on("unhandledRejection", listener);
            }
        }
    });

    it("stops a promise callback that never ends instead of hanging", () => {
        const child = loadInChild("Promise.resolve().then(() => { while (true) {} });", 100);
        expect(child.status, child.stderr).toBe(0);
        expect(failure(JSON.parse(child.stdout) as MobileLoadResult)).toContain("timed out");
    });

    it("stops a top level that never ends in a child process too", () => {
        const child = loadInChild("for (;;) {}", 100);
        expect(child.status, child.stderr).toBe(0);
        expect(failure(JSON.parse(child.stdout) as MobileLoadResult)).toContain("timed out");
    });
});

describe("loadOnMobile: what passes", () => {
    it("passes an empty bundle and one that only exports", async () => {
        expect(await loadOnMobile("")).toEqual({ ok: true });
        expect(await loadOnMobile("module.exports = { a: 1 };")).toEqual({ ok: true });
    });

    it("passes the same Node access guarded by Platform.isDesktop", async () => {
        const code = "const { Platform } = require('obsidian');\nif (Platform.isDesktop) { require('fs').readFileSync('a'); Buffer.from('x'); process.cwd(); }";
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("passes a class that extends Plugin, and does not run the plugin", async () => {
        const code = bundle(
            "import { Plugin, Notice, PluginSettingTab } from 'obsidian';\n" +
                "export default class P extends Plugin { async onload() { Buffer.from('x'); new Notice('hi'); } }\n" +
                "class Tab extends PluginSettingTab { display() { this.containerEl.empty(); } }\n" +
                "void Tab;",
        );
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("passes a namespace import of obsidian (esbuild copies the module's own keys)", async () => {
        const code = bundle("import * as obsidian from 'obsidian'; export class P extends obsidian.Plugin {} export const m = obsidian.Platform.isMobile; export const f = obsidian.normalizePath('a');");
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("gives the subclass its own methods and a real instance", async () => {
        const code =
            "const { Plugin } = require('obsidian');\n" +
            "class P extends Plugin { hello() { return 'hi'; } }\n" +
            "const p = new P();\n" +
            "if (!(p instanceof P) || p.hello() !== 'hi') throw new Error('subclass broken');\n" +
            "p.addCommand({ id: 'x' });\n" +
            "if (typeof new Plugin().registerEvent !== 'function') throw new Error('instance broken');";
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("passes the CodeMirror and Lezer packages the kit marks external", async () => {
        const code = bundle(
            "import { StateField } from '@codemirror/state'; import { ViewPlugin, Decoration } from '@codemirror/view'; import { Tree } from '@lezer/common';\n" +
                "export const f = StateField.define({ create: () => Decoration.none, update: (v) => v }); export const p = ViewPlugin.fromClass(class {}); void Tree;",
        );
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("passes document.createElement and window.addEventListener at the top level", async () => {
        const code =
            "const el = document.createElement('div'); el.classList.add('x'); el.style.display = 'none'; el.setAttribute('a', 'b');\n" +
            "document.body.appendChild(el); document.head.appendChild(document.createElement('style'));\n" +
            "window.addEventListener('resize', () => {}); document.addEventListener('click', () => {});\n" +
            "const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 1 1');";
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });

    it("provides the web and Obsidian globals a plugin uses at the top level", async () => {
        const code = [
            "const checks = {",
            "  windowIsGlobal: window === globalThis && self === globalThis && activeWindow === globalThis,",
            "  documents: activeDocument === document,",
            "  mobile: /Mobile/.test(navigator.userAgent),",
            "  url: new URL('https://a.b/c?d=1').searchParams.get('d') === '1' && new URLSearchParams('a=1').get('a') === '1',",
            "  text: new TextDecoder().decode(new TextEncoder().encode('é')) === 'é',",
            "  base64: atob(btoa('x')) === 'x',",
            "  clone: structuredClone({ a: 1 }).a === 1,",
            "  uuid: typeof crypto.randomUUID() === 'string' && crypto.getRandomValues(new Uint8Array(4)).length === 4 && typeof crypto.subtle.digest === 'function',",
            "  timers: typeof setTimeout(() => {}, 1) === 'number' && typeof setInterval(() => {}, 1) === 'number' && typeof requestAnimationFrame(() => {}) === 'number',",
            "  moment: typeof moment().format() !== 'undefined',",
            "  obsidianDom: typeof createDiv().createEl === 'function' && typeof createEl('a') === 'function' && typeof createSpan() === 'function',",
            "  fetch: typeof fetch('x').then === 'function',",
            "  storage: (localStorage.setItem('a', '1'), localStorage.getItem('a') === '1' && localStorage.getItem('b') === null),",
            "  noNode: typeof Buffer === 'undefined' && typeof process === 'undefined' && typeof global === 'undefined' && typeof __dirname === 'undefined',",
            "};",
            "console.log('quiet'); queueMicrotask(() => {});",
            "class Widget extends HTMLElement {} void Widget; new MutationObserver(() => {}); new ResizeObserver(() => {});",
            "const bad = Object.keys(checks).filter((key) => !checks[key]);",
            "if (bad.length) throw new Error('missing: ' + bad.join(', '));",
        ].join("\n");
        expect(failure(await loadOnMobile(code))).toBe("");
    });

    it("never runs a timer callback, so a late Node access cannot crash the check", async () => {
        expect(await loadOnMobile("setTimeout(() => { Buffer.from('x'); }, 0); requestAnimationFrame(() => process.cwd());")).toEqual({ ok: true });
    });

    it("keeps one bundle's variables out of the next load", async () => {
        expect(await loadOnMobile("globalThis.leak = 1;")).toEqual({ ok: true });
        expect(failure(await loadOnMobile("if (typeof leak !== 'undefined') throw new Error('leaked');"))).toBe("");
    });

    it("passes an esbuild bundle with the kit's footer", async () => {
        const code = `${bundle("export default class P { x = 1; }")}\nmodule.exports = module.exports.default || module.exports;`;
        expect(await loadOnMobile(code)).toEqual({ ok: true });
    });
});

/** One test per group of `declare global` in obsidian.d.ts: a plugin calls these at the top level and a bare context lacks them. */
describe("loadOnMobile: Obsidian's additions to the built-ins", () => {
    const run = async (code: string): Promise<string> => failure(await loadOnMobile(`${code}\nif (!ok) throw new Error('wrong result');`));

    it("Array: first, last, contains, remove, unique, shuffle, findLastIndex", async () => {
        expect(
            await run(
                "const a = [1, 2, 2, 3]; const ok = a.first() === 1 && a.last() === 3 && a.contains(2) && !a.contains(9) && a.unique().join() === '1,2,3' && a.findLastIndex((x) => x === 2) === 2" +
                    " && (a.remove(2), a.join() === '1,2,3') && a.shuffle() === a && a.length === 3 && [].first() === undefined && [].last() === undefined;",
            ),
        ).toBe("");
    });

    it("Array methods come from the context's own Array, and do not show up in for...in", async () => {
        expect(await run("const ok = [].unique() instanceof Array; let seen = false; for (const key in [1]) { if (key !== '0') seen = true; } if (seen) throw new Error('enumerable');")).toBe("");
    });

    it("String: contains and format", async () => {
        expect(await run("const ok = 'abc'.contains('b') && !'abc'.contains('z') && '{0}-{1}-{2}'.format('a', 'b') === 'a-b-{2}' && String.isString('x') && !String.isString(1);")).toBe("");
    });

    it("Math: clamp and square", async () => {
        expect(await run("const ok = Math.clamp(5, 0, 3) === 3 && Math.clamp(-1, 0, 3) === 0 && Math.clamp(2, 0, 3) === 2 && Math.square(4) === 16;")).toBe("");
    });

    it("Object.isEmpty and Number.isNumber", async () => {
        expect(await run("const ok = Object.isEmpty({}) && !Object.isEmpty({ a: 1 }) && Number.isNumber(1) && !Number.isNumber('1');")).toBe("");
    });

    it("the global functions isBoolean, fish and fishAll, sleep and nextFrame", async () => {
        expect(await run("const ok = isBoolean(true) && !isBoolean(1) && fish('a') === null && fishAll('a').length === 0 && sleep(5) instanceof Promise && nextFrame() instanceof Promise;")).toBe("");
    });

    it("leaves a built-in the runtime already has alone", async () => {
        expect(await run("const ok = [1, 2, 3].findLastIndex((x) => x < 3) === 1 && 'abc'.startsWith('a');")).toBe("");
    });
});

describe("loadOnMobile: the web globals of the context", () => {
    const run = async (code: string): Promise<string> => failure(await loadOnMobile(`${code}\nif (!ok) throw new Error('wrong result');`));

    it("customElements defines and looks up elements, and whenDefined resolves", async () => {
        expect(await run("class X extends HTMLElement {} customElements.define('x-a', X); const ok = customElements.get('x-a') === X && customElements.get('nope') === undefined && customElements.whenDefined('x-a') instanceof Promise;")).toBe("");
    });

    it("EventTarget and the HTML and SVG element classes can be extended and constructed", async () => {
        const code =
            "class T extends EventTarget { constructor() { super(); this.addEventListener('x', () => {}); } }\n" +
            "class B extends HTMLButtonElement {} class V extends SVGSVGElement {} class I extends HTMLInputElement {}\n" +
            "const ok = new T() instanceof T && new B() instanceof B && new V() instanceof V && new I() instanceof I && new T() instanceof EventTarget;";
        expect(await run(code)).toBe("");
    });

    it("indexedDB and app exist", async () => {
        expect(await run("const ok = typeof indexedDB.open === 'function' && typeof app.workspace.on === 'function';")).toBe("");
    });

    it("DOM collections can be iterated, spread and counted", async () => {
        const code =
            "const found = [...document.querySelectorAll('a')]; let n = 0; for (const el of document.body.children) { n++; }\n" +
            "for (const el of document.getElementsByClassName('x')) { n++; } document.querySelectorAll('a').forEach(() => { n++; });\n" +
            "const ok = found.length === 0 && n === 0 && document.querySelectorAll('a').length === 0 && Array.from(document.createElement('div').childNodes).length === 0;";
        expect(await run(code)).toBe("");
    });

    it("TextEncoder and TextDecoder make values of the context's own realm and round-trip UTF-8", async () => {
        const code =
            "const bytes = new TextEncoder().encode('aé€😀');\n" +
            "const ok = bytes instanceof Uint8Array && bytes.length === 10 && new TextDecoder().decode(bytes) === 'aé€😀' && new TextDecoder().decode(new Uint8Array([0xff, 0x61]).buffer) === '\\ufffda'" +
            " && new TextDecoder().decode(new Uint8Array([0xe2, 0x82])) === '\\ufffd\\ufffd' && new TextEncoder().encode().length === 0 && new TextDecoder().decode() === '';";
        expect(await run(code)).toBe("");
    });

    it("atob and btoa round-trip and reject text outside Latin-1", async () => {
        expect(await run("const ok = btoa('hello!') === 'aGVsbG8h' && btoa('a') === 'YQ==' && btoa('ab') === 'YWI=' && atob('YWI=') === 'ab' && atob(btoa('x\\xff')) === 'x\\xff';")).toBe("");
        expect(failure(await loadOnMobile("btoa('€');"))).toContain("Invalid character");
    });

    it("navigator, location and Platform are made of the context's own Object and Array", async () => {
        const code =
            "const { Platform } = require('obsidian');\n" +
            "const ok = navigator.languages instanceof Array && navigator.constructor === Object && Platform.constructor === Object && location.constructor === Object && /Mobile/.test(navigator.userAgent);";
        expect(await run(code)).toBe("");
    });

    it("does not hand the bundle the host's Function through navigator, console or Platform", async () => {
        const code =
            "const { Platform } = require('obsidian');\n" +
            "const reach = (o) => { try { return o.constructor.constructor('return typeof process')(); } catch { return 'blocked'; } };\n" +
            "const ok = [navigator, console, Platform, location, localStorage, performance, crypto].every((o) => reach(o) === 'undefined');";
        expect(await run(code)).toBe("");
    });
});

describe("createMobileContext", () => {
    it("answers require for Node builtins with undefined and for obsidian with a mobile Platform", () => {
        const { require } = createMobileContext();
        for (const id of ["fs", "node:fs", "path", "crypto", "child_process", "os", "electron", "electron/renderer", "node:test", "fs/promises"]) {
            expect(require(id), id).toBeUndefined();
        }
        const obsidian = require("obsidian") as { Platform: Record<string, boolean> };
        expect(obsidian.Platform.isMobile).toBe(true);
        expect(obsidian.Platform.isMobileApp).toBe(true);
        expect(obsidian.Platform.isDesktop).toBe(false);
        expect(require("obsidian")).toBe(obsidian);
    });

    it("answers require for the CodeMirror and Lezer packages with a stand-in, the same one each time", () => {
        const { require } = createMobileContext();
        const state = require("@codemirror/state");
        expect(state).toBeDefined();
        expect(require("@codemirror/state")).toBe(state);
        expect(require("@lezer/highlight")).toBeDefined();
    });

    it("builds a new context each time", () => {
        expect(createMobileContext().context).not.toBe(createMobileContext().context);
    });
});

describe("createStandIn", () => {
    it("is callable, constructible, chainable and extendable", () => {
        const standIn = createStandIn() as Record<string, () => Record<string, unknown>>;
        expect(() => standIn.a?.().b).not.toThrow();
        expect(standIn.same).toBe(standIn.same);
        class Sub extends (standIn as unknown as new () => object) {}
        expect(new Sub()).toBeInstanceOf(Sub);
    });

    it("is neither a thenable nor an iterable, and converts to a string", () => {
        const standIn = createStandIn() as { then?: unknown; [Symbol.iterator]?: unknown };
        expect(standIn.then).toBeUndefined();
        expect(standIn[Symbol.iterator]).toBeUndefined();
        // Conversion must not throw: a stand-in ends up in a template string or a JSON.parse argument.
        expect(Number.isNaN(Number(standIn))).toBe(true);
    });

    it("keeps what the code sets and the own values it was given", () => {
        const standIn = createStandIn({ given: 1 }) as { given: number; set?: number };
        standIn.set = 2;
        expect([standIn.given, standIn.set]).toEqual([1, 2]);
    });

    it("returns empty, iterable collections from querySelectorAll and children", () => {
        const standIn = createStandIn() as { querySelectorAll: (selector: string) => Iterable<unknown>; children: Iterable<unknown> };
        expect([...standIn.querySelectorAll("a")]).toEqual([]);
        expect(Array.from(standIn.children)).toEqual([]);
        let visited = 0;
        for (const element of standIn.querySelectorAll("a")) {
            visited += element === undefined ? 0 : 1;
        }
        expect(visited).toBe(0);
    });
});
