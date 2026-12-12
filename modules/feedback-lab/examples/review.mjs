// Node host adapter for an already-installed feedback-lab wheel.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const evidence = readFileSync(new URL("review.json", import.meta.url));
const python = process.argv[2];
if (!python) throw new Error("Choose an isolated Python interpreter with feedback-lab installed");
const run = spawnSync(python, ["-I", "-m", "feedback_lab", "evaluate"], {
  input: evidence, encoding: "utf8", timeout: 10000, maxBuffer: 65536, shell: false,
});
if (run.error || run.signal || run.status !== 1) throw new Error("Unexpected fixture decision");
const result = JSON.parse(run.stdout);
if (result.schema !== "feedback-lab.review/v1" || result.decision !== "insufficient_evidence") {
  throw new Error("Unexpected response");
}
console.log(JSON.stringify({ decision: result.decision, issues: result.issues }));
