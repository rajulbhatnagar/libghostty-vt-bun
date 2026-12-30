# Releasing

A release is nine packages of one version: one for each platform, and the main one. You push a version tag. [A workflow](../.github/workflows/release.yml) runs every test and uploads exactly the tested files to npm as [staged releases](https://docs.npmjs.com/staged-publishing). **Nothing is public until you approve it on npm** with two-factor sign-in. The workflow cannot do that, and there is no npm token anywhere.

## 1. Raise the version

A pull request that changes `version` in `package.json`, for example to `0.2.0`. The other eight packages take it from there. Only versions of three numbers are released, because npm would offer a `0.2.0-beta.1` to everybody as the latest.

Merge it, and wait until [the tests on `main`](https://github.com/rajulbhatnagar/libghostty-vt-bun/actions/workflows/test.yml?query=branch%3Amain) are green.

## 2. Tag it

```sh
git fetch origin
git tag v0.2.0 origin/main
git push origin v0.2.0
```

The tag is `v` and the version. The workflow stops at once if it is not, if the commit is not on `main`, or if `package.json` says `"private": true`.

## 3. Wait for the upload

[The run](https://github.com/rajulbhatnagar/libghostty-vt-bun/actions/workflows/release.yml) builds everything, tests it on all eight platforms, and then uploads. Its summary lists the nine packages with their stage ids and checksums.

**If `Test darwin-arm64` was cancelled,** GitHub had no Mac free within 15 minutes. That happens often, and nothing is wrong with the release. Run only that job again, as often as it takes:

- On the page of the run: **Re-run jobs**, then **Re-run failed jobs**.
- Or `gh run rerun <run id> --failed`. `gh run list --workflow release.yml` shows the id.

The other platforms keep their results. Once the Mac has passed, the same run goes on to the upload with the same files. This works for seven days. After that, GitHub has deleted the files: choose **Re-run all jobs**, which builds them again.

## 4. Approve it on npm

**The eight platform packages first, the main one last, and only when all eight are public.**

1. Sign in to [npm](https://www.npmjs.com) and open **Staged Packages** in the account settings.
2. Compare the version and the SHASUM of each package with the summary of the run.
3. **If Approve cannot be clicked yet, wait.** npm first checks every upload by itself, and keeps the button disabled until that is done. It takes a few minutes, and nothing is wrong.
4. Approve the eight packages whose names end in a platform, in any order. With **Add to batch** it takes one sign-in. If your account does not have that yet, approve them one by one. **Leave `libghostty-vt-bun` out of the batch:** in a batch one package can fail while the others go through.
5. Check that all eight are public. It can take a few minutes:

   ```sh
   bun scripts/release.ts public 0.2.0
   ```

6. When it says so, approve `libghostty-vt-bun`.

`npm stage approve <stage id>` does the same in a terminal. It needs npm 11.15 and Node 22.14, or newer.

**What users see in the meantime:** nothing new. Each version of the main package asks for platform packages of exactly its own version, so `bun add libghostty-vt-bun` gives the version before until the main one is approved. For the very first release there is none before: npm shows only its own placeholder, `0.0.0-stage`, which is not these bindings.

**Why the order matters:** if the main one is public and a platform package is not, the install succeeds with at most a warning, and the program then stops with "the native files are missing". With Bun it stays broken even after the missing package appears, until the user deletes `bun.lock` and `node_modules`.

## 5. Check the install

In an empty folder:

```sh
bun init --yes
bun add libghostty-vt-bun@0.2.0
bun -e 'import { Terminal } from "libghostty-vt-bun"; using t = new Terminal(80, 24); t.vtWrite("it works"); console.log(t.text())'
```

## When something goes wrong

**An uploaded version is used up.** Never move its tag to another commit. Raise the version and start again.

| What happened | What to do |
|---|---|
| The first job stopped: wrong tag, not on `main`, or private | Nothing was uploaded. Fix the cause, delete the tag (`git push origin :v0.2.0` and `git tag -d v0.2.0`), and tag again |
| A test failed | Nothing was uploaded. If it was chance, re-run the failed job. If not, fix it with a pull request, delete the tag, and tag the new commit |
| The upload stopped halfway | Approve nothing. **Re-run failed jobs.** What is uploaded with the same content is skipped, and the rest follows |
| It says that npm did not take a package because the version exists | An earlier upload arrived, but the workflow could not note it. Reject that one package on npm, then **Re-run failed jobs** |
| It says "different content" | It never replaces a version. Reject what is staged, and raise the version |
| npm says that the workflow is not signed in (`ENEEDAUTH`) | See the next section. Then **Re-run failed jobs** |
| Approving one of the eight failed | Do not approve the main one. Try that one again |
| Something is wrong, and some of the eight are already public | Reject the rest, and never approve the main one. Nobody installs the eight without it. Raise the version |
| The main one is public, and broken | `npm deprecate libghostty-vt-bun@0.2.0 "use 0.2.1"`, and release 0.2.1. A public version cannot be replaced, and npm allows removing one only within limits |

After you reject a package that the run has uploaded, do not run it again: it would skip that one, because its notes say that it is there.

## What npm and GitHub must know

This is set up once.

- **npm:** each of the nine packages has a [trusted publisher](https://docs.npmjs.com/trusted-publishers) with the repository `rajulbhatnagar/libghostty-vt-bun`, the workflow `release.yml`, the environment `npm`, and only `npm stage publish` allowed. Rename any of these, and npm refuses the workflow. **A new one expires after two days** without a successful publish: delete it then, and add it again.
- **GitHub:** the environment `npm` accepts only tags that start with `v`.
- **A new platform** needs its package on npm, with a trusted publisher, before the first release that has it.

The workflow pins Node, and with it npm. To raise them, change both numbers at the top of `release.yml`.
