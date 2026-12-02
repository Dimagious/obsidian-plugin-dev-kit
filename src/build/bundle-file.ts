import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { CommandContext } from "../cli/types.js";
import type { Manifest } from "../config/types.js";
import { findNodeDynamicImports, findNodeOnlyReferences, NODE_DYNAMIC_IMPORT_HINT, nodeDynamicImportLines } from "./bundle-check.js";
import { formatKib } from "./report.js";

/**
 * Runs the bundle checks on a built file and prints the result. Returns the exit code. The dynamic import check
 * runs for every plugin; the Node-only check is skipped for a desktop-only one.
 */
export function checkBundleFile(file: string, manifest: Manifest, ctx: CommandContext): number {
    const relative = path.relative(ctx.cwd, file);
    // A file outside the plugin would print as ../../x; the absolute path says more.
    const name = relative === "" || relative.startsWith("..") ? file : relative;
    if (!existsSync(file)) {
        ctx.reporter.failure("bundle", `${name} is missing: run \`opdk build\` first`);
        return 1;
    }
    const code = readFileSync(file, "utf8");
    const dynamicImports = findNodeDynamicImports(code);
    if (dynamicImports.length > 0) {
        ctx.reporter.failure("bundle", `${name} has a dynamic import() of a Node builtin:`, {
            details: nodeDynamicImportLines(dynamicImports),
            hint: NODE_DYNAMIC_IMPORT_HINT,
        });
        return 1;
    }
    if (manifest.isDesktopOnly === true) {
        ctx.reporter.info("bundle", `${manifest.id} is desktop only and Node is available there: skipping the Node-only check of ${name}`);
        return 0;
    }
    const problems = findNodeOnlyReferences(code);
    if (problems.length > 0) {
        ctx.reporter.failure("bundle", `${name} cannot run on mobile:`, {
            details: problems.map((problem) => `- ${problem}`),
            hint: "Check the esbuild platform: an Obsidian plugin bundles as `browser`.",
        });
        return 1;
    }
    ctx.reporter.success("bundle", `${name} is free of Node-only references (${formatKib(Buffer.byteLength(code))})`);
    return 0;
}
