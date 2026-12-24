// Copy, or check bytes against, the standalone OpenCode classifier.
import { copyFileSync, lstatSync, readFileSync, writeFileSync } from "node:fs";

const classifier = new URL("../opencode-plugins/permission-classifier/", import.meta.url);
const router = new URL("../plugins/permission-router/server/", import.meta.url);
const check = process.argv.includes("--check");

for (const name of ["canonicalizer.js", "hard-floor.js", "dirty-check.js"]) {
  const source = new URL(name, classifier);
  const target = new URL(`l1/${name}`, router);
  if (check) {
    if (!lstatSync(target, { throwIfNoEntry: false })?.isFile() || !readFileSync(source).equals(readFileSync(target))) {
      console.error(`Router L1 copy differs for ${name}. Run pnpm run sync:permission-l1.`);
      process.exitCode = 1;
    }
  } else {
    copyFileSync(source, target);
  }
}

const policy = JSON.parse(readFileSync(new URL("policy.json", classifier), "utf8"));
const compiled =
  "// Generated from the classifier's policy.json by scripts/sync-permission-l1.mjs.\n" +
  "// biome-ignore format: keep the generated policy on one line\n" +
  `export const RUNTIME_POLICY: unknown = ${JSON.stringify(policy)};\n`;
const policyModule = new URL("compiled-policy.ts", router);
if (check) {
  if (readFileSync(policyModule, "utf8") !== compiled) {
    console.error("Router default policy differs. Run pnpm run sync:permission-l1.");
    process.exitCode = 1;
  }
} else {
  writeFileSync(policyModule, compiled);
}
