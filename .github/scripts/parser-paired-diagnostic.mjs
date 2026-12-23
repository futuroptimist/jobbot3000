import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

const EXPECTED_REPOSITORY = "futuroptimist/jobbot3000";
const EXPECTED_REF = "refs/heads/kepler/jobbot-1238-paired-diagnostic";
const EXPECTED_NODE = "v20.20.2";
const EXPECTED_NPM = "10.8.2";
const LOCKS = Object.freeze({
  A: {
    sha: "ba27ccbacfd109fcfe1d5547021ca21d4a7fad63",
    packageBlob: "2a5a42dba556ac2b16b88c466e953bfddf95da53",
    lockBlob: "a99311f7c852aafed1ea9d72773dc7e54581247a",
    axe: "4.10.3",
    source: "input-base",
  },
  B: {
    sha: "ee386d73192cc5ae0100fa1451770a30b7f79349",
    packageBlob: "7441de6fc5be291513f14c5ad299cb10ae761080",
    lockBlob: "e879a903686faa67eacd8cdf3372de2b8053964f",
    axe: "4.11.0",
    source: "input-candidate",
  },
});
const COMMON_BLOBS = Object.freeze({
  "scripts/test-ci.js": "1d6b32697530c436d5ee7b3d541a79fc62af9414",
  "src/parser.js": "543914de56e15ea5394734b520e22c9fe116a0ed",
  "test/parser.fields.perf.test.js": "e2ce2e0be375c549cc252f8bac40740ed3a57fe8",
  "vitest.config.mjs": "5fbe1608083d916a49c7c7ca67b0107413356943",
});
export const SAMPLE_ORDER = Object.freeze(["A", "B", "B", "A"]);

const PARSER_TITLE = "outperforms the legacy field scanner";
const PARSER_RELATIVE_PATH = "test/parser.fields.perf.test.js";
const THRESHOLD = 0.85;
const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const EXPECTED_TESTS = 1761;
const EXPECTED_FILES = 160;

function invariant(value, reason) {
  if (!value) throw new Error(reason);
}

function capture(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  invariant(!result.error && result.status === 0, "provenance-command-failed");
  return result.stdout.trim();
}

function digest(cwd, file) {
  return capture("git", ["hash-object", "--", file], cwd);
}

function verifyCheckout(cwd, selection) {
  invariant(
    capture("git", ["rev-parse", "HEAD"], cwd) === selection.sha,
    "sha-mismatch",
  );
  invariant(
    capture("git", ["status", "--porcelain", "--untracked-files=no"], cwd) ===
      "",
    "dirty-input",
  );
  const blobs = {
    ...COMMON_BLOBS,
    "package.json": selection.packageBlob,
    "package-lock.json": selection.lockBlob,
  };
  for (const [file, expected] of Object.entries(blobs)) {
    invariant(digest(cwd, file) === expected, "input-blob-mismatch");
  }
  const lock = JSON.parse(
    readFileSync(path.join(cwd, "package-lock.json"), "utf8"),
  );
  invariant(
    lock.packages["node_modules/axe-core"].version === selection.axe,
    "axe-lock-mismatch",
  );
  invariant(
    lock.packages["node_modules/vitest"].version === "3.2.4",
    "vitest-lock-mismatch",
  );
  invariant(
    lock.packages["node_modules/@playwright/test"].version === "1.56.0",
    "playwright-lock-mismatch",
  );
}

export function verifyHost(env, osRelease, nodeVersion, npmVersion) {
  const osId = osRelease.match(/^ID=(?:"([^"]+)"|([^\n]+))$/m);
  const osVersion = osRelease.match(/^VERSION_ID=(?:"([^"]+)"|([^\n]+))$/m);
  invariant(env.GITHUB_ACTIONS === "true", "not-github-actions");
  invariant(env.GITHUB_EVENT_NAME === "push", "not-diagnostic-push");
  invariant(env.GITHUB_REPOSITORY === EXPECTED_REPOSITORY, "wrong-repository");
  invariant(env.GITHUB_REF === EXPECTED_REF, "wrong-activation-branch");
  invariant(env.GITHUB_RUN_ATTEMPT === "1", "rerun-not-authorized");
  invariant(env.GITHUB_ACTOR === "futuroptimist", "wrong-activation-actor");
  invariant((osId?.[1] ?? osId?.[2]) === "ubuntu", "wrong-operating-system");
  invariant((osVersion?.[1] ?? osVersion?.[2]) === "26.04", "wrong-os-version");
  invariant(env.RUNNER_ARCH === "X64", "wrong-runner-architecture");
  invariant(nodeVersion === EXPECTED_NODE, "wrong-node-version");
  invariant(npmVersion === EXPECTED_NPM, "wrong-npm-version");
  invariant(
    /^[0-9]+(?:\.[0-9]+){1,3}$/.test(env.ImageVersion ?? ""),
    "missing-runner-image-version",
  );
  invariant(/^[0-9]+$/.test(env.GITHUB_RUN_ID ?? ""), "missing-run-id");
  return {
    os: "Ubuntu 26.04",
    imageVersion: env.ImageVersion,
    node: nodeVersion,
    npm: npmVersion,
    runId: env.GITHUB_RUN_ID,
    attempt: 1,
  };
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

// Only the expected single test and a matching assertion failure can supply a ratio.
// Do not infer a passing ratio from total wall time or print arbitrary failures.
export function extractParserEvidence(report, exitCode, workspace) {
  const unknown = {
    status: "UNKNOWN",
    ratio: null,
    total: null,
    passed: null,
    failed: null,
    complete: false,
  };
  if (
    !report ||
    !Array.isArray(report.testResults) ||
    ![report.numTotalTests, report.numPassedTests, report.numFailedTests].every(
      validCount,
    ) ||
    report.numPassedTests + report.numFailedTests > report.numTotalTests
  ) {
    return unknown;
  }
  const matches = report.testResults.filter(
    (entry) =>
      typeof entry.name === "string" &&
      path.resolve(workspace, entry.name) ===
        path.join(workspace, PARSER_RELATIVE_PATH),
  );
  if (matches.length !== 1 || !Array.isArray(matches[0].assertionResults))
    return unknown;
  const assertions = matches[0].assertionResults;
  if (assertions.length !== 1 || assertions[0].title !== PARSER_TITLE)
    return unknown;
  const test = assertions[0];
  const counts = {
    total: report.numTotalTests,
    passed: report.numPassedTests,
    failed: report.numFailedTests,
    complete:
      report.testResults.length === EXPECTED_FILES &&
      report.numTotalTests === EXPECTED_TESTS &&
      report.numPassedTests + report.numFailedTests === report.numTotalTests,
  };
  if (test.status === "passed" && matches[0].status === "passed") {
    return { status: "PASS", ratio: null, ...counts };
  }
  if (
    test.status === "failed" &&
    matches[0].status === "failed" &&
    exitCode !== 0
  ) {
    const messages = Array.isArray(test.failureMessages)
      ? test.failureMessages
      : [];
    const raw = messages.flatMap((message) =>
      typeof message === "string"
        ? [
            ...message.matchAll(
              /expected (\d+(?:\.\d+)?(?:e[+-]?\d+)?) to be less than 0\.85\b/gi,
            ),
          ]
        : [],
    );
    const numbers = [...new Set(raw.map((match) => Number(match[1])))];
    const ratio =
      numbers.length === 1 &&
      Number.isFinite(numbers[0]) &&
      numbers[0] >= THRESHOLD
        ? numbers[0]
        : null;
    return { status: "FAIL", ratio, ...counts };
  }
  return { ...unknown, ...counts };
}

// Preserve every phase failure and missing/inconsistent report. A diagnostic
// failure must fail the job even if all other samples complete successfully.
export function classifySamples(samples) {
  if (samples.length !== SAMPLE_ORDER.length) return 1;
  for (let i = 0; i < SAMPLE_ORDER.length; i += 1) {
    const sample = samples[i];
    if (
      sample.label !== SAMPLE_ORDER[i] ||
      sample.identityOk !== true ||
      ["install", "typecheck", "prepare", "units"].some(
        (key) => sample[key]?.exitCode !== 0,
      ) ||
      sample.parser?.status !== "PASS" ||
      sample.parser.complete !== true ||
      sample.parser?.failed !== 0 ||
      !validCount(sample.parser?.total) ||
      !validCount(sample.parser?.passed) ||
      sample.parser.total === 0 ||
      sample.parser.total !== sample.parser.passed
    ) {
      return 1;
    }
  }
  return 0;
}

function runPhase(cwd, env, directory, name, command, args, seconds) {
  const fd = openSync(path.join(directory, name + ".log"), "wx", 0o600);
  const start = performance.now();
  try {
    // GNU timeout signals the process group, preventing orphaned test children.
    // Raw command output remains in ephemeral runner files and is never uploaded.
    const result = spawnSync(
      "timeout",
      ["--kill-after=20s", seconds + "s", command, ...args],
      {
        cwd,
        env,
        stdio: ["ignore", fd, fd],
      },
    );
    return {
      exitCode: result.status ?? 125,
      durationMs: Math.round(performance.now() - start),
    };
  } finally {
    closeSync(fd);
  }
}

// Only the diagnostic process may write the GitHub command/summary channels.
// The exact-ref tests and npm lifecycle scripts do not need runtime tokens.
export function isolatedEnvironment(sourceEnv, cwd, sha, npmCache) {
  const env = { ...sourceEnv };
  for (const key of Object.keys(env)) {
    if (
      /(?:TOKEN|SECRET|PASSWORD|CREDENTIAL|API_KEY)/i.test(key) ||
      /^GITHUB_(?:OUTPUT|ENV|PATH|STEP_SUMMARY|STATE)$/.test(key)
    )
      delete env[key];
  }
  delete env.JOBBOT_PREPARED_PLAYWRIGHT;
  env.GITHUB_SHA = sha;
  env.GITHUB_WORKSPACE = cwd;
  env.npm_config_cache = npmCache;
  env.PLAYWRIGHT_BROWSERS_PATH = path.join(cwd, ".cache", "ms-playwright");
  env.NO_PROXY = [
    ...new Set(
      [
        ...(sourceEnv.NO_PROXY || "").split(","),
        "localhost",
        "127.0.0.1",
        "::1",
      ].filter(Boolean),
    ),
  ].join(",");
  return env;
}

function skippedPhase() {
  return { exitCode: null, durationMs: null };
}

function readReport(file, sample) {
  try {
    if (!existsSync(file) || statSync(file).size > MAX_REPORT_BYTES)
      return null;
    const report = JSON.parse(readFileSync(file, "utf8"));
    return extractParserEvidence(report, sample.units.exitCode, sample.cwd);
  } catch {
    return null;
  }
}

function rowCell(phase) {
  return phase.exitCode === null
    ? "NOT_RUN"
    : `exit ${phase.exitCode}, ${phase.durationMs} ms`;
}

function outputSummary(summaryFile, provenance, samples, status) {
  const rendered = [
    "## Paired parser diagnostic (not a release qualification)",
    "",
    `- Run ${provenance.runId}, attempt ${provenance.attempt}; ${provenance.os}, runner image ${provenance.imageVersion}; Node ${provenance.node}, npm ${provenance.npm}.`,
    `- A: ${LOCKS.A.sha}; axe-core ${LOCKS.A.axe}. B: ${LOCKS.B.sha}; axe-core ${LOCKS.B.axe}.`,
    "- Four fresh isolated checkouts and cold npm caches; setup attempted for all samples before measured units; order A/B/B/A. No third pair or retry.",
    "- Expected matched full unit suite: 160 test files and 1,761 tests. Other counts are incomplete for this comparison.",
    "- Full unfiltered Vitest unit phase. Browser preparation matched the image workflow, but no browser E2E, smoke image, or publication ran.",
    "- Parser ratios are available only from the unchanged test's precise assertion on failure; unavailable does not mean zero or pass.",
    "",
    "| Sample | Identity | Install | Typecheck | Browser prep | Unit exit/time | Parser gate | Failed ratio | Unit passed/total/failed | Complete report |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  samples.forEach((s, i) => {
    const parser = s.parser;
    const counts =
      parser?.total == null
        ? "UNKNOWN"
        : `${parser.passed}/${parser.total}/${parser.failed}`;
    const ratio = parser?.ratio == null ? "UNAVAILABLE" : String(parser.ratio);
    rendered.push(
      `| ${i + 1} (${s.label}) | ${s.identityOk ? "VERIFIED" : "FAILED"} | ${rowCell(s.install)} | ${rowCell(s.typecheck)} | ${rowCell(s.prepare)} | ${rowCell(s.units)} | ${parser?.status ?? "UNKNOWN"} | ${ratio} | ${counts} | ${parser?.complete ? "YES" : "NO"} |`,
    );
  });
  rendered.push(
    "",
    `Diagnostic outcome: ${status === 0 ? "PASS" : "FAIL OR INCOMPLETE"}`,
  );
  appendFileSync(summaryFile, rendered.join("\n") + "\n");
}

function main() {
  try {
    const provenance = verifyHost(
      process.env,
      readFileSync("/etc/os-release", "utf8"),
      process.version,
      capture("npm", ["--version"], process.cwd()),
    );
    invariant(
      typeof process.env.GITHUB_WORKSPACE === "string",
      "missing-workspace",
    );
    invariant(
      typeof process.env.GITHUB_STEP_SUMMARY === "string",
      "missing-summary-path",
    );
    const workspace = process.env.GITHUB_WORKSPACE;
    const sources = Object.fromEntries(
      Object.entries(LOCKS).map(([label, selection]) => [
        label,
        path.join(workspace, selection.source),
      ]),
    );
    for (const [label, source] of Object.entries(sources))
      verifyCheckout(source, LOCKS[label]);

    const directory = mkdtempSync(
      path.join(process.env.RUNNER_TEMP || tmpdir(), "jobbot-paired-"),
    );
    const samples = SAMPLE_ORDER.map((label) => ({
      label,
      identityOk: false,
      install: skippedPhase(),
      typecheck: skippedPhase(),
      prepare: skippedPhase(),
      units: skippedPhase(),
      parser: null,
    }));

    // Prepare all four independent installations before the measured unit phase.
    // This avoids comparing a host before and after first-time system dependency setup.
    for (const [i, sample] of samples.entries()) {
      const selection = LOCKS[sample.label];
      sample.dir = path.join(directory, "sample-" + (i + 1));
      // Clone to an isolated sibling repo so prepare hooks and test writes cannot
      // affect the other sample; --no-hardlinks prevents mutable object sharing.
      // The clone uses only the verified checkout, never a mutable remote name.
      const cwd = sample.dir;
      try {
        capture(
          "git",
          [
            "clone",
            "--local",
            "--no-hardlinks",
            "--no-checkout",
            sources[sample.label],
            cwd,
          ],
          directory,
        );
        capture("git", ["checkout", "--detach", selection.sha], cwd);
        capture(
          "git",
          [
            "remote",
            "set-url",
            "origin",
            "https://github.com/futuroptimist/jobbot3000.git",
          ],
          cwd,
        );
        verifyCheckout(cwd, selection);
        sample.identityOk = true;
        sample.cwd = cwd;
        // Use separate cold caches; no cache read/write via GitHub Actions.
        sample.env = isolatedEnvironment(
          process.env,
          cwd,
          selection.sha,
          path.join(directory, "npm-cache-" + (i + 1)),
        );
        capture(
          "node",
          ["scripts/app-release-contract.mjs", "validate"],
          cwd,
          sample.env,
        );
        sample.install = runPhase(
          cwd,
          sample.env,
          directory,
          "install-" + i,
          "npm",
          ["ci"],
          240,
        );
        if (sample.install.exitCode !== 0) continue;
        const axe = JSON.parse(
          readFileSync(
            path.join(cwd, "node_modules/axe-core/package.json"),
            "utf8",
          ),
        );
        invariant(axe.version === selection.axe, "installed-axe-mismatch");
        verifyCheckout(cwd, selection);
        sample.typecheck = runPhase(
          cwd,
          sample.env,
          directory,
          "typecheck-" + i,
          "npm",
          ["run", "typecheck"],
          90,
        );
        if (sample.typecheck.exitCode !== 0) continue;
        sample.prepare = runPhase(
          cwd,
          sample.env,
          directory,
          "prepare-" + i,
          "npm",
          ["run", "prepare:test"],
          240,
        );
      } catch {
        sample.identityOk = false;
        // Continue collecting the remaining matched samples, but fail final.
      }
    }
    for (const [i, sample] of samples.entries()) {
      if (
        !sample.identityOk ||
        sample.install.exitCode !== 0 ||
        sample.typecheck.exitCode !== 0 ||
        sample.prepare.exitCode !== 0
      )
        continue;
      try {
        verifyCheckout(sample.cwd, LOCKS[sample.label]);
        const report = path.join(directory, "unit-" + i + ".json");
        // Keep the default reporter and add a JSON receipt; no test filtering,
        // mocking, threshold change, or retry. The identical reporting policy
        // applies to both inputs. Browser phase intentionally not run.
        sample.units = runPhase(
          sample.cwd,
          {
            ...sample.env,
            PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1",
          },
          directory,
          "units-" + i,
          path.join(sample.cwd, "node_modules/.bin/vitest"),
          [
            "run",
            "--reporter=default",
            "--reporter=json",
            "--outputFile=" + report,
          ],
          420,
        );
        sample.parser = readReport(report, sample);
        verifyCheckout(sample.cwd, LOCKS[sample.label]);
      } catch {
        sample.identityOk = false;
      }
    }
    const status = classifySamples(samples);
    outputSummary(process.env.GITHUB_STEP_SUMMARY, provenance, samples, status);
    if (status !== 0) process.exitCode = 1;
  } catch {
    // Never leak raw host or test data into an Actions log.
    console.error("Paired diagnostic preflight failed; no result qualified.");
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main();
