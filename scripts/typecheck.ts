import { spawn } from "node:child_process";

interface Step {
  name: string;
  cmd: string[];
}

const steps: Step[] = [
  { name: "checker", cmd: ["tsc", "-p", "checker"] },
  { name: "api", cmd: ["tsc", "-p", "api"] },
  { name: "infra", cmd: ["tsc", "-p", "infra"] },
  { name: "scripts", cmd: ["tsc", "-p", "scripts"] },
  { name: "site", cmd: ["tsc", "-p", "site", "--noEmit", "--runExternalCode"] },
];

function runStep(step: Step): Promise<{ name: string; code: number; output: string }> {
  return new Promise((resolve) => {
    const [bin, ...args] = step.cmd;
    if (!bin) {
      resolve({ name: step.name, code: 1, output: "empty command" });
      return;
    }
    const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.on("error", (err) => {
      resolve({ name: step.name, code: 1, output: `${err.message}\n` });
    });
    child.on("close", (code) => {
      resolve({
        name: step.name,
        code: code ?? 1,
        output: Buffer.concat(chunks).toString("utf8"),
      });
    });
  });
}

const results = await Promise.all(steps.map(runStep));

let failed = false;
for (const r of results) {
  if (r.code !== 0) {
    failed = true;
    process.stderr.write(`\n[typecheck:${r.name}] failed (exit ${r.code}):\n`);
    process.stderr.write(r.output);
  } else if (r.output.trim().length > 0) {
    process.stdout.write(r.output);
  }
}

if (failed) {
  process.exit(1);
}
