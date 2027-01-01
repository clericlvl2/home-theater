# Contributing

## Checks

```sh
bun run type-check
bun run check-comments
bun test
bun run build
bun run smoke
bun run build-deb
bun run check-deb # installs and removes the package with sudo
```

- `check.yml` runs on pull requests, on Linux and Windows: release notes, type check, tests, build and
  smoke test. On Linux, the package is installed, tested and removed too.
- `release.yml` runs on `v*` tags. It checks the tag, runs the type check, the tests, the build and the smoke
  test on both systems, and publishes the files that were tested.
- `check-comments` is not part of any workflow and is run by hand.

## Release notes

`CHANGELOG.md` has one section per version, `## <version>`. The release takes its description from the section of
the version in `package.json`; without this section `check.yml` and `release.yml` fail.

- Each change that a user can notice adds one line, in the same pull request.
- A line has 80 characters at most, including `- `.
- A line starts with `Added:`, `Changed:`, `Fixed:` or `Removed:` and ends with a period.
- The style is formal and impersonal: no "you", "we" or "I".
- A line states a fact about the app, not about the code: no judgements ("better", "improved"), exclamation
  marks, emoji, names or mentions.
- A section contains only such lines, without an introduction or explanations.

`release-notes.ts` checks the length, the start, the period, the pronouns, `!` and `@`.

## Tests

Tests are next to the source files, `*.test.ts`. `src/testSetup.ts` gives them a temporary data folder.

`smoke.ts` runs the executable from `dist/`, or the one given as an argument, through setup, download,
adding and deleting a video, a restart, a damaged `state.json` and a stop.

- It downloads about 200 MB and needs two free ports from 8231 to 8240.
- Its data and media are in a new temporary folder. The path is printed at the start. The folder takes about
  750 MB and is not deleted.
- After a failure, it prints the status and the log of the app and exits with code 1.

| Variable | Meaning | Default |
|---|---|---|
| `HOME_THEATER_DATA` | Data folder. If set, nothing is written outside it and the media folder | See README |
| `HOME_THEATER_PORT` | Port of the control page | 8097 |
| `HOME_THEATER_STABLE_MS` | Time without changes before a new file is added | 120000 |
| `HOME_THEATER_SYNC_MS` | Shortest time between two scans | 60000 |

The library port is `port` in `state.json`. `smoke.ts` writes it before the first start, to
leave port 8096 free.

## Start and stop

- Executables are compared by their real paths. A copy that was started by another copy has the
  variable `HOME_THEATER_STARTED_BY_COPY` and never starts a third one.
- Before the start, Jellyfin processes from an earlier run are found by the path of their executable. A process
  that does not stop in 20 seconds is killed.
- The downloaded archives are kept until the first successful start, which is recorded in `runtime/started.txt`.
  If Jellyfin does not start before that, everything is unpacked again, once per run of the app.
- "Turn off" waits 10 seconds for the current work, then stops the server.

## Linux package

`build-deb.ts` packs the executable from `dist/`. `src/platform/package.ts` has the paths of the package.

- An executable at `/usr/lib/home-theater/home-theater` is packaged. It does not copy itself to the data folder and
  does not write a menu entry. At the start it removes the copy and the menu entry of the plain executable.
- The menu entry of the package has another name than the one in the home directory. With the same name, the entry in
  the home directory would hide it and start the old copy.
- The package has no maintainer scripts. A running app continues after an update or a removal; the next start from the
  menu replaces an older one.

## Windows executable

`build.ts` sets the icon, the program name and the version through `compile.windows`. Bun ignores these options
on other systems without an error, so the build checks the finished file and fails if one of them is missing.
Bun 1.3.11 also ignores `hideConsole`; `build.ts` changes the subsystem field of the file itself.

## Comments

- One line, 76 characters or less, including the comment marks.
- Above a function, starts with a verb: "Copies the app, because the downloaded file may be deleted."
- Uses plain words and full sentences.
- Is written only if the code does not show the reason or a limitation.
- Anything longer is documentation and belongs in this file.

## Changes to the web client

`src/runtime/signIn.ts` patches the Jellyfin web client at each start of the server.

- The viewer account is signed in once per browser tab. After signing out, the sign-in page is shown, which
  allows signing in as `admin`.
- The sign-in page is hidden during the automatic sign-in. It is shown if the sign-in fails, and after 5 seconds
  in any case.
- The page title and the icons are replaced.
- `index.html` and `runtime.bundle.js` have unchanged copies, `*.orig`. The patch always starts from them. For a
  client patched by v0.1.0, the copies are made by undoing its edits; the strings of v0.1.0 stay in the code for
  this. A copy without the expected strings is replaced in the same way.
- `PATCH_VERSION` is part of the chunk name and of the bundle address, because browsers keep the old files.
  Increase it with each change of the patch.
- The patch looks for exact strings of the 12.4 client. If a string is missing, the client is left unchanged
  and the sign-in page is shown. Update the strings together with the Jellyfin version.
