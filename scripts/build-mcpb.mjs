// Builds dist/reloadpi-<version>.mcpb (Claude Desktop extension).
// Stages a clean copy (no .env, production deps only), stamps the package.json
// version into the manifest, then runs `mcpb pack`.
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execSync } from "node:child_process";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const stage = mkdtempSync(join(tmpdir(), "reloadpi-mcpb-"));
const run = (cmd, cwd = stage) => execSync(cmd, { cwd, stdio: "inherit" });

try {
  for (const f of ["index.js", "package.json", "package-lock.json"]) copyFileSync(join(root, f), join(stage, f));
  cpSync(join(root, "lib"), join(stage, "lib"), { recursive: true });
  const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8"));
  manifest.version = pkg.version;
  writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2));

  run("npm ci --omit=dev --no-audit --no-fund");
  mkdirSync(join(root, "dist"), { recursive: true });
  const out = join(root, "dist", `reloadpi-${pkg.version}.mcpb`);
  run(`npx -y @anthropic-ai/mcpb pack . "${out}"`);
  console.log(`\nBuilt ${out}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
