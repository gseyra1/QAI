# Frozen files of earlier releases

Each folder here is named after a release of QAI and holds the scenarios
(`*.qai.yaml`) and the resolutions (`.qai/resolutions/*.json`) of the example
journeys exactly as they were in `examples/` at the tag of that release, with
the same layout.

`src/engine/compat.files.test.ts` loads them, checks them, replays them
through `qai check` and `qai run` against the demo applications
(`fixtures/shop`, `fixtures/library`), and serialises the resolutions again in
memory to compare the result with the file, all with the QAI of today. A file
a user wrote with an earlier release must keep its meaning and its verdict;
this is where a change that breaks that promise is seen first.

## Never edit these files

Not to fix a typo, not to reformat, not to make a test pass. The bytes are the
evidence, line endings and final newlines included: the test holds the SHA-256
of every file and fails on any difference, and `.gitattributes` keeps git from
converting or "fixing" them.

When the test goes red, the files stay as they are:

- **A change of QAI** makes a frozen file refused, inconsistent, red, or
  green with a new warning: the change broke compatibility. Fix the change.
  If the refusal is deliberate, add the case to `LISTED_SHAPES` in the test,
  where it is reviewed as a compatibility break.
- **A demo application** has to change in a way these files cannot follow:
  freeze the page as it was at the tag next to the files, and the journeys of
  that version are replayed against it. `LISTED_SHAPES` is not the answer
  here: nothing was refused, and a listed journey no longer proves anything.

  ```sh
  v=0.6.0; app=shop
  mkdir -p "fixtures/compat/$v/app/$app"
  git show "v$v:fixtures/$app/index.html" > "fixtures/compat/$v/app/$app/index.html"
  ```

  Then add `<version>/app/<application>/index.html` and its hash to `FROZEN`
  in the test, and say why in the change that touches the application.
- **The example state provider** (`examples/states-example.ts`) is what
  installs the states these scenarios declare, and it is not frozen. It has
  to keep `client-connecte` and `visiteur-anonyme`, whatever the examples
  become.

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
