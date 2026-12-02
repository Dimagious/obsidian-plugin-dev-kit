import { readFileSync } from "node:fs";
import path from "node:path";
import type { CommandContext } from "../cli/types.js";
import type { Manifest } from "../config/types.js";
import { loadOnMobile, MOBILE_LOAD_HINT, MOBILE_LOAD_WARNING_HINT } from "./mobile-load.js";

/** The failure line, shared by `opdk build` and `opdk release check`. */
export function mobileLoadMessage(name: string, error: string): string {
    return `${name} throws at load on mobile: ${error}`;
}

/** The warning line for a promise the top level left rejected. */
export function mobileLoadWarningMessage(name: string, error: string): string {
    return `${name} loads on mobile, but a promise from its top level rejected: ${error}`;
}

/**
 * Loads a built `main.js` the way a phone would and prints the result. Returns the exit code. Not for desktop-only
 * plugins (Node is there) and not when `build.mobileLoadCheck` is false.
 */
export async function checkMobileLoadFile(file: string, manifest: Manifest, enabled: boolean, ctx: CommandContext): Promise<number> {
    const name = path.relative(ctx.cwd, file) || file;
    if (manifest.isDesktopOnly === true) {
        ctx.reporter.info("mobile", `${manifest.id} is desktop only: skipping the mobile load of ${name}`);
        return 0;
    }
    if (!enabled) {
        ctx.reporter.info("mobile", 'disabled by "build.mobileLoadCheck: false" in opdk.config.mjs, skipping the mobile load');
        return 0;
    }
    const result = await loadOnMobile(readFileSync(file, "utf8"));
    if (!result.ok) {
        ctx.reporter.failure("mobile", mobileLoadMessage(name, result.error), { hint: MOBILE_LOAD_HINT });
        return 1;
    }
    for (const warning of result.warnings ?? []) {
        ctx.reporter.warn("mobile", mobileLoadWarningMessage(name, warning));
        ctx.reporter.info("mobile", MOBILE_LOAD_WARNING_HINT);
    }
    ctx.reporter.success("mobile", `${name} loads on mobile`);
    return 0;
}
