/**
 * CI only (.github/workflows/ci.yml, `test` job): says in one short line which step failed and why,
 * as a job output, an error annotation and the job summary. Plain JS without dependencies, because
 * the step that failed may be `npm ci`.
 */
import console from "node:console";
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";

const MAX_LENGTH = 110; // Up to four of these make up one job name.
const temp = process.env.RUNNER_TEMP ?? ".";

function read(name) {
  try {
    return readFileSync(path.join(temp, name), "utf8");
  } catch {
    return "";
  }
}

function firstFailedTest() {
  let results;
  try {
    results = JSON.parse(read("test-results.json"));
  } catch {
    return "no test results, the run was cut off";
  }
  const files = results.testResults ?? [];
  const failed = files.flatMap((file) =>
    file.assertionResults
      .filter((test) => test.status === "failed")
      .map((test) => ({ file: file.name, title: test.title, message: test.failureMessages?.[0] })),
  );
  // A failing beforeAll/afterAll or import fails the file but none of its tests, and for a hook the
  // report has no message either.
  const broken = files.find((file) => file.status === "failed");
  const first = failed[0] ?? {
    file: broken?.name,
    title: "",
    message: broken?.message || "a hook or the import failed",
  };
  if (!first.file) return "no failed test, an error outside the tests";
  const more = failed.length > 1 ? ` (+${failed.length - 1})` : "";
  // The message goes first: the title can be looked up, the measured value cannot.
  return `${path.basename(first.file)}${more}: ${(first.message ?? "").split("\n")[0].replace(/^\w*Error: /, "")} | ${first.title}`;
}

function lastLine(log) {
  const lines = log
    .split("\n")
    .filter((line) => line.trim() !== "" && !/^npm (error|ERR!)/.test(line));
  return lines.at(-1) ?? "no output";
}

const steps = Object.entries(JSON.parse(process.env.STEPS || "{}"));
const step = steps.find(([, { outcome }]) => outcome === "failure" || outcome === "cancelled");
const detail = { test: firstFailedTest, verify_pack: () => lastLine(read("verify-pack.log")) };
const reason = step
  ? [step[0], step[1].outcome === "cancelled" ? "cancelled" : "", detail[step[0]]?.() ?? ""]
      .filter(Boolean)
      .join(" ")
  : "checkout or setup";

const key = process.env.OUTPUT_KEY ?? "unknown";
const line = `${key}: ${reason}`
  .replace(/[^\x20-\x7e]+/g, " ") // One line of plain text, whatever the message contained.
  .slice(0, MAX_LENGTH);

console.log(`::error title=What failed::${line}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${key}=[${line}]\n`);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
