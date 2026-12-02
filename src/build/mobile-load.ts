import { webcrypto } from "node:crypto";
import { builtinModules } from "node:module";
import vm from "node:vm";
import { MOBILE_GLOBALS_SCRIPT } from "./mobile-globals.js";

/**
 * The bundle has to load where the plugin claims to run, and the text patterns of `bundle-check.ts` can both
 * miss a Node dependency and flag one that is guarded. So the production `main.js` is also executed once, in a
 * `node:vm` context shaped like Obsidian on a phone: no `Buffer`, no `process`, `require("fs")` gives
 * `undefined`, `Platform.isMobile` is true. The top level runs, and so do the promise callbacks it queues, all
 * inside the timeout. The plugin class is never instantiated and no timer fires, so the check does not depend on
 * a list of names and does not flag guarded code, and it only covers code that runs at load. A promise the
 * top level leaves rejected is reported as a warning: Obsidian logs it and still loads the plugin.
 *
 * A false positive fails a release, so a web or Obsidian global that is missing here is a bug in this file:
 * add it to the stand-in, never weaken the check.
 */

/** How long the top level of a bundle, and the promise callbacks it queues, may run, in milliseconds. A real plugin loads in a few. */
export const MOBILE_LOAD_TIMEOUT_MS = 3000;

/** Printed after the failure so the fix is in the message. The second sentence is for the case where the kit, not the plugin, is wrong. */
export const MOBILE_LOAD_HINT =
    "A Node module or global is reached at the top level; move it behind Platform.isDesktop or into a desktop-only module. " +
    "If this global exists in Obsidian, the kit is missing it: set `build.mobileLoadCheck: false` for now and report it.";

/** Printed after the warning for a promise that the top level leaves rejected. */
export const MOBILE_LOAD_WARNING_HINT =
    "Obsidian logs this and still loads the plugin, so the build is not failed. If the code needs a Node global, guard it with Platform.isDesktop.";

/** The mobile values of Obsidian's `Platform`. */
const MOBILE_PLATFORM: Readonly<Record<string, boolean>> = {
    isMobile: true,
    isDesktop: false,
    isMobileApp: true,
    isDesktopApp: false,
    isPhone: true,
    isTablet: false,
    isAndroidApp: true,
    isIosApp: false,
    isMacOS: false,
    isWin: false,
    isLinux: false,
    isSafari: false,
};

const noop = (): void => undefined;

/** Methods whose result is a DOM collection (`NodeList`, `HTMLCollection`): empty, but it can be iterated and spread. */
const COLLECTION_METHODS: ReadonlySet<string> = new Set(["querySelectorAll", "getElementsByClassName", "getElementsByTagName", "getElementsByTagNameNS", "getElementsByName", "findAll", "findAllSelf"]);
const COLLECTION_PROPERTIES: ReadonlySet<string> = new Set(["childNodes", "children"]);

/**
 * A callable, constructible object on which every property is another stand-in, so any export of a module or any
 * method of a DOM element exists and can be called, chained or extended. Properties the code sets, and the
 * `own` ones, win. `then` is absent, so a stand-in is never mistaken for a thenable, and it converts to a string.
 * DOM collections (`querySelectorAll()`, `children`) are empty iterables. Nothing else is iterable.
 *
 * `moduleRoot` is for what `require` returns: esbuild's `__toESM` copies own keys onto an object that inherits
 * from the module's prototype (`import * as obsidian`), so that prototype has to be a stand-in too.
 */
export function createStandIn(own: Readonly<Record<string | symbol, unknown>> = {}, moduleRoot = false): object {
    const target = function standIn(): void {
        // The body does not matter: the proxy answers every call.
    };
    for (const key of Reflect.ownKeys(own)) {
        Object.defineProperty(target, key, { value: own[key], writable: true, enumerable: true, configurable: true });
    }
    const children = new Map<string, object>();
    let prototype: object | undefined;
    const proxy: object = new Proxy(target, {
        get(subject, key, receiver) {
            if (key === Symbol.toPrimitive) {
                return () => "[stand-in]";
            }
            if (typeof key === "symbol") {
                return Object.hasOwn(subject, key) ? (Reflect.get(subject, key, receiver) as unknown) : undefined;
            }
            if (key === "then") {
                return undefined;
            }
            // A subclass inherits from `prototype`, so it must answer every method too; the function's own one would not.
            if (key !== "prototype" && Object.hasOwn(subject, key)) {
                return Reflect.get(subject, key, receiver) as unknown;
            }
            if (key === "__esModule") {
                return true;
            }
            if (COLLECTION_METHODS.has(key)) {
                return () => createCollection();
            }
            let child = children.get(key);
            if (child === undefined) {
                child = COLLECTION_PROPERTIES.has(key) ? createCollection() : createStandIn();
                children.set(key, child);
            }
            return child;
        },
        apply: () => createStandIn(),
        construct(_subject, _args, newTarget) {
            // `new Plugin()` has to answer every method; `class X extends Plugin` has to build an X.
            return newTarget === proxy ? createStandIn() : (Reflect.construct(Object, [], newTarget) as object);
        },
        getPrototypeOf(subject) {
            if (!moduleRoot) {
                return Reflect.getPrototypeOf(subject);
            }
            prototype ??= createStandIn();
            return prototype;
        },
    });
    return proxy;
}

function createCollection(): object {
    return createStandIn({
        length: 0,
        item: (): null => null,
        forEach: noop,
        [Symbol.iterator]: function* empty(): Generator<never> {
            // No elements: the stand-in DOM is empty.
        },
    });
}

/** Names `require` answers with `undefined`: the Node builtins (with and without `node:`) and Electron. */
const NODE_BUILTINS: ReadonlySet<string> = new Set(builtinModules);

function isNodeOnly(id: string): boolean {
    return id.startsWith("node:") || NODE_BUILTINS.has(id) || id === "electron" || id.startsWith("electron/");
}

export interface MobileContext {
    readonly context: vm.Context;
    readonly require: (id: string) => unknown;
}

/** Web classes that a bundle may extend or construct at the top level. Stand-ins: extendable, and every method answers. */
const WEB_CONSTRUCTORS: readonly string[] = [
    "EventTarget", "Node", "Element", "HTMLElement", "SVGElement", "Document", "DocumentFragment", "ShadowRoot", "Text", "Range", "Selection",
    "Event", "CustomEvent", "KeyboardEvent", "MouseEvent", "PointerEvent", "TouchEvent", "NodeList", "HTMLCollection",
    "MutationObserver", "ResizeObserver", "IntersectionObserver", "DOMParser", "XMLSerializer", "Image", "Audio", "Worker", "XMLHttpRequest",
    "WebSocket", "File", "FileReader", "MessageChannel", "BroadcastChannel", "CSSStyleSheet", "CSSStyleDeclaration", "DOMRect", "DOMException",
    "Path2D", "OffscreenCanvas", "PerformanceObserver", "Headers", "Request", "Response", "FormData", "Blob", "AbortSignal", "Window", "CSS",
    "HTMLAnchorElement", "HTMLAudioElement", "HTMLBodyElement", "HTMLButtonElement", "HTMLCanvasElement", "HTMLDetailsElement",
    "HTMLDialogElement", "HTMLDivElement", "HTMLFormElement", "HTMLHeadElement", "HTMLHeadingElement", "HTMLIFrameElement",
    "HTMLImageElement", "HTMLInputElement", "HTMLLabelElement", "HTMLLIElement", "HTMLLinkElement", "HTMLMediaElement", "HTMLOListElement",
    "HTMLOptionElement", "HTMLParagraphElement", "HTMLPreElement", "HTMLScriptElement", "HTMLSelectElement", "HTMLSpanElement",
    "HTMLStyleElement", "HTMLTableCellElement", "HTMLTableElement", "HTMLTableRowElement", "HTMLTemplateElement", "HTMLTextAreaElement",
    "HTMLUListElement", "HTMLVideoElement",
    "SVGCircleElement", "SVGDefsElement", "SVGGElement", "SVGGraphicsElement", "SVGLineElement", "SVGPathElement", "SVGRectElement",
    "SVGSVGElement", "SVGTextElement", "SVGUseElement",
];

/** Globals that are objects, not classes: Obsidian's `app` and the storage APIs a plugin only touches when it runs. */
const WEB_OBJECTS: readonly string[] = ["app", "indexedDB", "history", "caches", "visualViewport"];

/** Globals Obsidian adds to the window (`createDiv`, `ajax`, ...) and window functions that are only called, not read, at load. */
const OBSIDIAN_GLOBAL_FUNCTIONS: readonly string[] = [
    "createDiv", "createEl", "createSpan", "createSvg", "createFragment", "ajax", "ajaxPromise", "ready", "moment", "getComputedStyle", "matchMedia",
    "requestIdleCallback", "cancelIdleCallback", "cancelAnimationFrame", "addEventListener", "removeEventListener", "dispatchEvent", "postMessage",
    "getSelection", "open", "close", "focus", "blur", "scrollTo",
];

/**
 * The values of the context a phone gives a plugin. Pure: it only builds objects, nothing is run or written.
 * `window`, `self`, `activeWindow` and `globalThis` are the context itself; `global`, `Buffer`, `process` and
 * `__dirname` do not exist. Plain data (`navigator`, `Platform`, the text codecs) is built inside the context,
 * `MOBILE_GLOBALS_SCRIPT`, so it is made of the context's own `Object`, `Array` and `Uint8Array`.
 */
export function createMobileContext(): MobileContext {
    const document = createStandIn({ readyState: "complete", body: createStandIn(), head: createStandIn(), documentElement: createStandIn() });
    const host = {
        getRandomValues: (array: Uint8Array): Uint8Array => webcrypto.getRandomValues(array),
        randomUUID: (): string => webcrypto.randomUUID(),
        subtle: createStandIn(),
        URL,
        URLSearchParams,
        AbortController,
        structuredClone,
    };
    const sandbox: Record<string, unknown> = { document, activeDocument: document, __opdkHost: host };
    for (const name of [...WEB_CONSTRUCTORS, ...WEB_OBJECTS, ...OBSIDIAN_GLOBAL_FUNCTIONS]) {
        sandbox[name] ??= createStandIn();
    }
    // `afterEvaluate` drains the promise queue inside `runInContext`, so the timeout covers it.
    const context = vm.createContext(sandbox, { microtaskMode: "afterEvaluate" });
    vm.runInContext(MOBILE_GLOBALS_SCRIPT, context);
    Reflect.deleteProperty(context, "__opdkHost");
    Reflect.set(Reflect.get(context, "navigator") as object, "clipboard", createStandIn());

    const platform = vm.runInContext(`(${JSON.stringify(MOBILE_PLATFORM)})`, context) as object;
    const obsidian = createStandIn({ Platform: platform }, true);
    const modules = new Map<string, object>([["obsidian", obsidian]]);
    const require = (id: string): unknown => {
        if (isNodeOnly(id)) {
            return undefined;
        }
        let module = modules.get(id);
        if (module === undefined) {
            // `@codemirror/*` and `@lezer/*` are external and Obsidian provides them; any other external is not ours to judge.
            module = createStandIn({}, true);
            modules.set(id, module);
        }
        return module;
    };
    return { context, require };
}

export type MobileLoadResult =
    | { readonly ok: true; /** What promises of the top level rejected with, when any did. Absent otherwise. */ readonly warnings?: readonly string[] }
    | { readonly ok: false; readonly error: string };

/** `Name: message` of whatever the bundle threw; it comes from another realm, so `instanceof Error` is no use. */
function describeThrown(thrown: unknown): string {
    if (typeof thrown === "object" && thrown !== null) {
        const name: unknown = Reflect.get(thrown, "name");
        const message: unknown = Reflect.get(thrown, "message");
        if (typeof message === "string") {
            return typeof name === "string" && name !== "" ? `${name}: ${message}` : message;
        }
    }
    return String(thrown);
}

/**
 * Collects what the promises of the bundle's context reject with. Node reports them on `process` one turn after
 * the code ran, so the listener has to be in place until `stop()`, and the listeners the host already has (the
 * kit's own, a test runner's) are moved aside so a bundle's rejection is not also reported as the kit's. A
 * rejection of a host-realm promise is none of the bundle's: it is handed to those listeners as before.
 */
function collectRejections(): { readonly reasons: unknown[]; readonly stop: () => void } {
    const reasons: unknown[] = [];
    const previous = process.listeners("unhandledRejection");
    const listener = (reason: unknown, promise: Promise<unknown>): void => {
        if (!(promise instanceof Promise)) {
            reasons.push(reason);
            return;
        }
        if (previous.length === 0) {
            throw reason;
        }
        for (const other of previous) {
            other.call(process, reason, promise);
        }
    };
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", listener);
    return {
        reasons,
        stop: () => {
            process.off("unhandledRejection", listener);
            for (const other of previous) {
                process.on("unhandledRejection", other);
            }
        },
    };
}

/**
 * Runs the top level of a cjs bundle in a mobile-shaped context, and the promise callbacks it queues. Pass means
 * the bundle loaded (`warnings` lists promises it left rejected); fail carries what it threw or that it timed
 * out. `require`, `module` and `exports` are the arguments of a wrapper function, as Obsidian passes them.
 */
export async function loadOnMobile(code: string, options: { readonly timeoutMs?: number } = {}): Promise<MobileLoadResult> {
    const { context, require } = createMobileContext();
    const module = { exports: {} };
    const wrapped = `(function (exports, require, module) {${code}\n}).call(__opdk.module.exports, __opdk.module.exports, __opdk.require, __opdk.module);`;
    Reflect.set(context, "__opdk", { module, require });
    const rejections = collectRejections();
    let failure: string | undefined;
    try {
        vm.runInContext(wrapped, context, { filename: "main.js", timeout: options.timeoutMs ?? MOBILE_LOAD_TIMEOUT_MS });
    } catch (thrown) {
        failure = describeThrown(thrown);
    }
    try {
        // The event for a rejection fires after the code ran, on the next turn; wait for it on both paths.
        await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
        rejections.stop();
        Reflect.deleteProperty(context, "__opdk");
    }
    if (failure !== undefined) {
        return { ok: false, error: failure };
    }
    return rejections.reasons.length === 0 ? { ok: true } : { ok: true, warnings: rejections.reasons.map(describeThrown) };
}
