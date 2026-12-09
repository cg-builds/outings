// The project check: typecheck, lint, tests, in that order.
// Exits non-zero on the first failure. Runs the same on Windows, macOS, Linux and CI.
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const steps = [
  { name: "typecheck", cmd: "npx", args: ["tsc", "--noEmit"] },
  { name: "lint", cmd: "npx", args: ["biome", "check", "."] },
  { name: "tests", cmd: "npx", args: ["vitest", "run"] },
];

for (const step of steps) {
  console.log(`\n== ${step.name} ==`);
  const started = Date.now();
  // One fixed command string (no user input), run through the shell so npx resolves on Windows.
  const result = spawnSync([step.cmd, ...step.args].join(" "), {
    cwd: root,
    stdio: "inherit",
    shell: true,
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.error) {
    console.error(`check: ${step.name} could not start: ${result.error.message}`);
    process.exit(1);
  }
  if (result.status !== 0) {
    console.error(`\ncheck FAILED at ${step.name} (${seconds}s)`);
    process.exit(result.status ?? 1);
  }
  console.log(`${step.name} passed (${seconds}s)`);
}

console.log("\ncheck passed");
