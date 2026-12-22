# Pull request CI

The `tests` workflow runs on pull requests targeting `main`, in the merge queue (`merge_group`), on pushes to `main`, and on manual dispatch. It uses read-only repository permissions, no live credentials, and disposable hosted runners. It does not publish images or deploy anything; on some changes it builds images to check them (see below). PR runs test GitHub's proposed merge commit.

The single **CI passed** status from GitHub Actions is the required check. It passes only when the complete configured test matrix and the workspace typecheck both succeed; failed, cancelled and skipped dependencies do not pass, apart from the two intended skips described below. The merge queue needs the `merge_group` trigger to produce that status on its temporary branch.

**Docs-only fast lane.** A `changes` job lists the files a pull request (or a merge-queue entry) changes. When every one is a Markdown file under `docs/`, the test matrix and the workspace typecheck are skipped on purpose. The name check, the name-guard's own test and the four box tests that read documents (`docs tests`) still run, and **CI passed** accepts the skipped jobs only in that case. A push, a manual run, 300 or more changed files, or any error in the listing means a full run.

**Slow jobs are split.** The box and keeper tests each run as two shards (`box 1/2`, `box 2/2`, `keeper 1/2`, `keeper 2/2`). The extra Python checks run in shard 1 only.

**Retries are reported.** Every test job runs vitest with `--retry=1`: a failing test is run once more. `scripts/vitest-retry-report.mjs` lists each test that passed only on the retry in the run summary and as a warning annotation, so a real intermittent fault stays visible.

Otherwise, test jobs run without path filters. board-evals requires a model and is not run, and slack-relay and sync-jobs are not workspace packages and have no test scripts. A green gate is not image-probe or deployment validation.

To limit wasted Actions minutes, a newer commit cancels only an earlier run for the same PR. Main and manual runs have independent concurrency groups. Each job has a timeout; a full run without image checks has 17 test jobs, one typecheck, one changes job and one gate. Tests still run after merging to main. Draft PRs also run checks.

**Console image check.** A change to the console image's inputs (the console, the packages and box code it is built from, `images/**`, the lockfile and patches) also builds the console image and runs its probes, without publishing. **CI passed** requires it on those changes.

**Image and install check.** When a pull request (or merge-queue entry) changes `services/box/sql/**`, an image probe under `services/keeper/tests/` or `services/box/tests/`, the real-install harness under `services/box/tests/real-install/`, `.github/workflows/**`, any `Dockerfile` or `images/**`, the `changes` job asks for the `keeper and neutral runtime images` workflow and the `images` job calls it. It builds and probes only the images the change affects and never publishes. **CI passed** then requires it to succeed; for every other change it requires the `images` job to be skipped, so such pull requests are not held up. If the file list cannot be read, the check runs. On a risky change the whole gate takes about 36 minutes (the merge queue allows 60). Main still gets its own run after each merge, and a manual run is still possible on any branch.

Other image publishing workflows retain their existing triggers. A manual run publishes commit-specific images but does not deploy them.

## Image builds in the public repository

PR checks run automatically. Image workflows can be dispatched manually; automatic image
builds require the repository variable `BUILD_IMAGES=true`. Publishing images additionally
requires `PUBLISH_IMAGES=true` and explicit GHCR package access for this repository.
A manual run of the console, sync-jobs, or keeper and neutral runtime workflows publishes
only when its `publish` box is ticked, whatever `PUBLISH_IMAGES` says.
Both variables are unset at the public source launch. Builds do not deploy services.
A public source repository does not imply that existing private container packages are public.
