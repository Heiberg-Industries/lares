// A vitest reporter for CI. Run with `--retry=1`, it lists every test that failed once and then
// passed on the retry, so a retry never hides a real intermittent fault. The list goes into the
// run summary (GITHUB_STEP_SUMMARY) and into a warning annotation on the run.
import { appendFileSync } from "node:fs";

export default class RetryReport {
  constructor() {
    this.retried = [];
  }

  onTestCaseResult(testCase) {
    const diagnostic = testCase.diagnostic?.();
    const retries = diagnostic?.retryCount ?? 0;
    if (retries > 0 && testCase.result().state === "passed") {
      this.retried.push({ name: testCase.fullName, file: testCase.module.relativeModuleId, retries });
    }
  }

  onTestRunEnd() {
    if (this.retried.length === 0) return;
    const job = process.env.RETRY_REPORT_LABEL || process.cwd();
    for (const { name, file } of this.retried) {
      console.log(`::warning title=Test passed only on retry (${job})::${file} > ${name}`);
    }
    const summary = process.env.GITHUB_STEP_SUMMARY;
    if (!summary) return;
    const lines = [
      `### Tests that passed only on retry (${job})`,
      "",
      "| Test file | Test | Retries |",
      "| --- | --- | --- |",
      ...this.retried.map(({ name, file, retries }) => `| \`${file}\` | ${name.replace(/\|/g, "\\|")} | ${retries} |`),
      "",
    ];
    appendFileSync(summary, `${lines.join("\n")}\n`);
  }
}
