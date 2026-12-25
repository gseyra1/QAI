# Frozen files of earlier releases

Each folder here is named after a release of QAI and holds the scenarios
(`*.qai.yaml`) and the resolutions (`.qai/resolutions/*.json`) of the example
journeys exactly as they were in `examples/` at the tag of that release, with
the same layout.

`src/engine/compat.files.test.ts` loads them, checks them, replays them
against the demo applications (`fixtures/shop`, `fixtures/library`) and writes
them back, with the QAI of today. A file a user wrote with an earlier release
must keep its meaning and its verdict; this is where a change that breaks that
promise is seen first.

## Never edit these files

Not to fix a typo, not to reformat, not to make a test pass. The test holds
the SHA-256 of every file and fails on any difference.

- A frozen file is refused, inconsistent or red after a change: the change
  broke compatibility. Fix the change, or, if the refusal is deliberate, add
  the case to `LISTED_SHAPES` in the test, where it is reviewed.
- A demo application has to change in a way these files cannot follow: keep
  the files, and say why in the change that touches the application.

## Adding a release

The files come out of git, so the bytes are the ones of the tag:

```sh
v=0.6.0
git ls-tree -r --name-only "v$v" examples \
  | grep -E '\.qai\.yaml$|/\.qai/resolutions/[^/]*\.json$' \
  | while read -r f; do
      mkdir -p "fixtures/compat/$v/$(dirname "${f#examples/}")"
      git show "v$v:$f" > "fixtures/compat/$v/${f#examples/}"
    done
```

Then declare the version and the hashes of its files in the test. Existing
folders are left as they are.
