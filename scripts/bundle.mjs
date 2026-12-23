#!/usr/bin/env node
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outFile = path.join(rootDir, "scripts", "bridge.mjs");

await build({
  entryPoints: [path.join(rootDir, "src", "index.ts")],
  outfile: outFile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  minify: false,
  sourcemap: false,
  external: ["node:*"],
  banner: {
    js: [
      'import { createRequire as __agyCreateRequire } from "node:module";',
      "const require = __agyCreateRequire(import.meta.url);",
    ].join("\n"),
  },
});

fs.chmodSync(outFile, 0o755);
console.log(`[bundle] Built standalone MCP bridge -> ${path.relative(rootDir, outFile)}`);
