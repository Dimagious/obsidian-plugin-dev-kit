/**
 * The part of the mobile context that is evaluated inside it, so these objects belong to the context's own realm:
 * `new TextEncoder().encode('a') instanceof Uint8Array` and `navigator.languages instanceof Array` hold for the
 * bundle, and `navigator.constructor.constructor` is the context's `Function`, not the host's.
 *
 * It also installs what Obsidian adds to the built-ins (`declare global` in `obsidian.d.ts`): a plugin calls
 * `list.contains(x)` or `Math.clamp(a, 0, 1)` at the top level and a bare context would throw on it.
 *
 * Plain JavaScript in a string because it runs in another context. `host` carries the few functions that only
 * the host has. This is not a security boundary: the bundle is code the developer just built.
 */
export const MOBILE_GLOBALS_SCRIPT = String.raw`(function (g, host) {
    "use strict";
    function def(target, name, value) {
        if (!(name in target)) {
            Object.defineProperty(target, name, { value: value, writable: true, configurable: true, enumerable: false });
        }
    }

    // Obsidian's additions to the built-ins.
    def(Array.prototype, "first", function () { return this[0]; });
    def(Array.prototype, "last", function () { return this[this.length - 1]; });
    def(Array.prototype, "contains", function (target) { return this.includes(target); });
    def(Array.prototype, "remove", function (target) {
        var index = this.indexOf(target);
        if (index !== -1) { this.splice(index, 1); }
    });
    def(Array.prototype, "shuffle", function () {
        for (var i = this.length - 1; i > 0; i--) {
            var j = Math.floor(Math.random() * (i + 1));
            var swap = this[i]; this[i] = this[j]; this[j] = swap;
        }
        return this;
    });
    def(Array.prototype, "unique", function () { return Array.from(new Set(this)); });
    def(Array.prototype, "findLastIndex", function (predicate) {
        for (var i = this.length - 1; i >= 0; i--) {
            if (predicate(this[i], i, this)) { return i; }
        }
        return -1;
    });
    def(String.prototype, "contains", function (target) { return this.includes(target); });
    def(String.prototype, "format", function () {
        var args = arguments;
        return this.replace(/{(\d+)}/g, function (match, index) { return args[index] !== undefined ? args[index] : match; });
    });
    def(String, "isString", function (value) { return typeof value === "string"; });
    def(Number, "isNumber", function (value) { return typeof value === "number"; });
    def(Object, "isEmpty", function (value) { return Object.keys(value).length === 0; });
    def(Math, "clamp", function (value, min, max) { return Math.min(Math.max(value, min), max); });
    def(Math, "square", function (value) { return value * value; });
    g.isBoolean = function (value) { return typeof value === "boolean"; };
    g.fish = function () { return null; };
    g.fishAll = function () { return []; };
    g.sleep = function () { return Promise.resolve(); };
    g.nextFrame = function () { return Promise.resolve(); };

    // The window.
    g.window = g; g.self = g; g.top = g; g.parent = g; g.frames = g; g.activeWindow = g;
    // No timer ever fires: it only has to hand back an id.
    g.setTimeout = function () { return 1; };
    g.setInterval = function () { return 1; };
    g.requestAnimationFrame = function () { return 1; };
    g.clearTimeout = function () {};
    g.clearInterval = function () {};
    g.queueMicrotask = function (callback) { Promise.resolve().then(callback); };
    g.fetch = function () { return new Promise(function () {}); };
    g.navigator = {
        userAgent: "Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36",
        platform: "Linux armv8l",
        language: "en-US",
        languages: ["en-US"],
        onLine: true,
        maxTouchPoints: 5,
    };
    g.location = {
        href: "app://obsidian.md/index.html", protocol: "app:", origin: "app://obsidian.md", host: "obsidian.md",
        hostname: "obsidian.md", pathname: "/index.html", search: "", hash: "",
    };
    g.screen = { width: 390, height: 844 };
    g.devicePixelRatio = 1;
    g.innerWidth = 390;
    g.innerHeight = 844;
    g.performance = { now: function () { return 0; }, mark: function () {}, measure: function () {} };
    g.console = {};
    ["log", "info", "warn", "error", "debug", "trace", "dir", "table", "group", "groupCollapsed", "groupEnd", "time", "timeEnd", "assert", "count", "clear"].forEach(function (name) {
        g.console[name] = function () {};
    });

    function createStorage() {
        var values = new Map();
        return {
            getItem: function (key) { return values.has(key) ? values.get(key) : null; },
            setItem: function (key, value) { values.set(key, String(value)); },
            removeItem: function (key) { values.delete(key); },
            clear: function () { values.clear(); },
            key: function (index) { var keys = Array.from(values.keys()); return index < keys.length ? keys[index] : null; },
            get length() { return values.size; },
        };
    }
    g.localStorage = createStorage();
    g.sessionStorage = createStorage();

    g.crypto = {
        getRandomValues: function (array) { return host.getRandomValues(array); },
        randomUUID: function () { return host.randomUUID(); },
        subtle: host.subtle,
    };

    var registry = new Map();
    g.customElements = {
        define: function (name, constructor) { registry.set(name, constructor); },
        get: function (name) { return registry.get(name); },
        whenDefined: function (name) { return Promise.resolve(registry.get(name)); },
        upgrade: function () {},
    };

    var BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    g.btoa = function (text) {
        var input = String(text);
        var out = "";
        for (var i = 0; i < input.length; i += 3) {
            var a = input.charCodeAt(i), b = input.charCodeAt(i + 1), c = input.charCodeAt(i + 2);
            if (a > 255 || b > 255 || c > 255) { throw new Error("Invalid character"); }
            var n = (a << 16) | ((b || 0) << 8) | (c || 0);
            out += BASE64[(n >> 18) & 63] + BASE64[(n >> 12) & 63] + (i + 1 < input.length ? BASE64[(n >> 6) & 63] : "=") + (i + 2 < input.length ? BASE64[n & 63] : "=");
        }
        return out;
    };
    g.atob = function (text) {
        var input = String(text).replace(/[=\s]+$/, "");
        var out = "";
        var bits = 0, length = 0;
        for (var i = 0; i < input.length; i++) {
            var value = BASE64.indexOf(input[i]);
            if (value === -1) { throw new Error("The string to be decoded is not correctly encoded."); }
            bits = (bits << 6) | value; length += 6;
            if (length >= 8) { length -= 8; out += String.fromCharCode((bits >> length) & 255); }
        }
        return out;
    };

    g.TextEncoder = class TextEncoder {
        get encoding() { return "utf-8"; }
        encode(text) {
            var out = [];
            for (var ch of String(text === undefined ? "" : text)) {
                var code = ch.codePointAt(0);
                if (code >= 0xd800 && code <= 0xdfff) { code = 0xfffd; }
                if (code < 0x80) { out.push(code); }
                else if (code < 0x800) { out.push(0xc0 | (code >> 6), 0x80 | (code & 63)); }
                else if (code < 0x10000) { out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); }
                else { out.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)); }
            }
            return new Uint8Array(out);
        }
    };
    g.TextDecoder = class TextDecoder {
        constructor(label) { this.encoding = label === undefined ? "utf-8" : String(label).toLowerCase(); }
        decode(input) {
            if (input === undefined) { return ""; }
            var bytes = ArrayBuffer.isView(input) ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength) : new Uint8Array(input);
            var out = "";
            for (var i = 0; i < bytes.length;) {
                var first = bytes[i];
                var extra = first < 0x80 ? 0 : first >= 0xf0 && first < 0xf8 ? 3 : first >= 0xe0 ? 2 : first >= 0xc0 ? 1 : -1;
                if (extra === -1 || i + extra >= bytes.length) {
                    out += "\ufffd"; i++; continue;
                }
                var code = extra === 0 ? first : first & (0x3f >> extra);
                var valid = true;
                for (var k = 1; k <= extra; k++) {
                    var next = bytes[i + k];
                    if ((next & 0xc0) !== 0x80) { valid = false; break; }
                    code = (code << 6) | (next & 63);
                }
                if (!valid || code > 0x10ffff) { out += "\ufffd"; i++; continue; }
                out += String.fromCodePoint(code);
                i += extra + 1;
            }
            return out;
        }
    };

    g.URL = host.URL; g.URLSearchParams = host.URLSearchParams; g.AbortController = host.AbortController; g.structuredClone = host.structuredClone;
})(this, __opdkHost);`;
