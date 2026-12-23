import { test } from "node:test";
import assert from "node:assert/strict";
import {
  SAMPLE_ORDER,
  classifySamples,
  extractParserEvidence,
  verifyHost,
  isolatedEnvironment,
} from "./parser-paired-diagnostic.mjs";

const workspace = "/tmp/diagnostic-fixture";
const host = {
  GITHUB_ACTIONS: "true",
  GITHUB_EVENT_NAME: "push",
  GITHUB_REPOSITORY: "futuroptimist/jobbot3000",
  GITHUB_REF: "refs/heads/kepler/jobbot-1238-paired-diagnostic",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_ACTOR: "futuroptimist",
  RUNNER_ARCH: "X64",
  ImageVersion: "20261129.15.1",
  GITHUB_RUN_ID: "123",
};
const release = 'ID=ubuntu\nVERSION_ID="26.04"\n';

test("requires exact hosted activation, Linux version, Node/npm, and image provenance", () => {
  assert.equal(
    verifyHost(host, release, "v20.20.2", "10.8.2").os,
    "Ubuntu 26.04",
  );
  for (const [key, value] of [
    ["GITHUB_EVENT_NAME", "workflow_dispatch"],
    ["GITHUB_REPOSITORY", "other/jobbot3000"],
    ["GITHUB_REF", "refs/heads/main"],
    ["GITHUB_RUN_ATTEMPT", "2"],
    ["GITHUB_ACTOR", "other"],
    ["RUNNER_ARCH", "ARM64"],
    ["ImageVersion", "unsafe|text"],
  ]) {
    assert.throws(() =>
      verifyHost({ ...host, [key]: value }, release, "v20.20.2", "10.8.2"),
    );
  }
  assert.throws(() =>
    verifyHost(host, release.replace("26.04", "24.04"), "v20.20.2", "10.8.2"),
  );
  assert.throws(() => verifyHost(host, release, "v20.20.1", "10.8.2"));
  assert.throws(() => verifyHost(host, release, "v20.20.2", "11.0.0"));
});

function report(status, failureMessages = []) {
  const failed = status === "failed" ? 1 : 0;
  return {
    numPassedTests: 1761 - failed,
    numFailedTests: failed,
    numTotalTests: 1761,
    testResults: [
      ...Array.from({ length: 159 }, (_, i) => ({
        name: workspace + "/test/other-" + i + ".test.js",
        status: "passed",
      })),
      {
        name: workspace + "/test/parser.fields.perf.test.js",
        status,
        assertionResults: [
          {
            title: "outperforms the legacy field scanner",
            status,
            failureMessages,
          },
        ],
      },
    ],
  };
}

test("extracts only fixed parser assertion ratios and never invents passing measurements", () => {
  const pass = extractParserEvidence(report("passed"), 0, workspace);
  assert.deepEqual(pass, {
    status: "PASS",
    ratio: null,
    complete: true,
    total: 1761,
    passed: 1761,
    failed: 0,
  });
  const fail = extractParserEvidence(
    report("failed", [
      "AssertionError: expected 0.8761875270246147 to be less than 0.85",
    ]),
    1,
    workspace,
  );
  assert.equal(fail.status, "FAIL");
  assert.equal(fail.ratio, 0.8761875270246147);
  assert.equal(fail.complete, true);
});

test("ambiguous/unknown failure, wrong threshold, contradictory exit, or missing test cannot qualify", () => {
  const ambiguous = extractParserEvidence(
    report("failed", [
      "expected 0.876 to be less than 0.85",
      "expected 0.884 to be less than 0.85",
    ]),
    1,
    workspace,
  );
  assert.equal(ambiguous.status, "FAIL");
  assert.equal(ambiguous.ratio, null);
  assert.equal(
    extractParserEvidence(
      report("failed", ["expected 0.876 to be less than 0.95"]),
      1,
      workspace,
    ).ratio,
    null,
  );
  assert.equal(
    extractParserEvidence(
      report("failed", ["expected 0.876 to be less than 0.85"]),
      0,
      workspace,
    ).status,
    "UNKNOWN",
  );
  const missing = report("passed");
  missing.testResults.pop();
  assert.equal(extractParserEvidence(missing, 0, workspace).status, "UNKNOWN");
  const partial = report("passed");
  partial.testResults.shift();
  assert.equal(extractParserEvidence(partial, 0, workspace).complete, false);
  const contradictory = report("passed");
  contradictory.numPassedTests = 1762;
  assert.equal(
    extractParserEvidence(contradictory, 0, workspace).status,
    "UNKNOWN",
  );
});

const passPhase = Object.freeze({ exitCode: 0, durationMs: 1 });
function completeSamples() {
  return SAMPLE_ORDER.map((label) => ({
    label,
    identityOk: true,
    install: passPhase,
    typecheck: passPhase,
    prepare: passPhase,
    units: passPhase,
    parser: extractParserEvidence(report("passed"), 0, workspace),
  }));
}

test("fixed ABBA order and every phase gate are required; failures cannot be masked", () => {
  assert.deepEqual(SAMPLE_ORDER, ["A", "B", "B", "A"]);
  assert.equal(classifySamples(completeSamples()), 0);
  assert.equal(classifySamples(completeSamples().slice(0, 3)), 1);
  for (const key of ["install", "typecheck", "prepare", "units"]) {
    const samples = completeSamples();
    samples[2][key] = { exitCode: 124, durationMs: 100 };
    assert.equal(classifySamples(samples), 1, key);
  }
  for (const change of [
    { identityOk: false },
    { label: "A" },
    { parser: extractParserEvidence(report("failed"), 1, workspace) },
    { parser: null },
    { parser: { ...completeSamples()[0].parser, complete: false } },
  ]) {
    const samples = completeSamples();
    Object.assign(samples[1], change);
    assert.equal(classifySamples(samples), 1);
  }
  const wrongOtherUnit = completeSamples();
  wrongOtherUnit[0].units = { exitCode: 1, durationMs: 30 };
  assert.equal(classifySamples(wrongOtherUnit), 1);
});

test("isolates npm cache and candidate identity and strips token and workflow-command channels", () => {
  const env = isolatedEnvironment(
    {
      GITHUB_TOKEN: "not-a-real-token",
      ACTIONS_RUNTIME_TOKEN: "not-a-real-token",
      GITHUB_OUTPUT: "/wrong",
      GITHUB_STEP_SUMMARY: "/wrong",
      GITHUB_SHA: "wrong",
      GITHUB_WORKSPACE: "/wrong",
      JOBBOT_PREPARED_PLAYWRIGHT: "1",
      NO_PROXY: "example.invalid",
    },
    workspace,
    "candidate-sha",
    "/temp/sample-cache",
  );
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.ACTIONS_RUNTIME_TOKEN, undefined);
  assert.equal(env.GITHUB_OUTPUT, undefined);
  assert.equal(env.GITHUB_STEP_SUMMARY, undefined);
  assert.equal(env.JOBBOT_PREPARED_PLAYWRIGHT, undefined);
  assert.equal(env.GITHUB_SHA, "candidate-sha");
  assert.equal(env.GITHUB_WORKSPACE, workspace);
  assert.equal(env.npm_config_cache, "/temp/sample-cache");
  assert.equal(
    env.PLAYWRIGHT_BROWSERS_PATH,
    workspace + "/.cache/ms-playwright",
  );
  assert.equal(env.NO_PROXY, "example.invalid,localhost,127.0.0.1,::1");
});
