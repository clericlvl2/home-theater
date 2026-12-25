# Contributing

## Checks

```sh
bun run type-check
bun run check-comments
bun test
bun run build
bun run smoke
```

- `check.yml` runs on pull requests, on Linux and Windows: type check, tests, build and smoke test.
- `release.yml` runs on `v*` tags: tag check, type check and build. It does not run the tests.
- `check-comments` is not part of any workflow and is run by hand.

## Tests

Tests are next to the source files, `*.test.ts`. `src/testSetup.ts` gives them a temporary data folder.

`smoke.ts` runs the executable from `dist/` through setup, download, adding and deleting a video, a restart, a
damaged `state.json` and a stop.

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
  this.
- `PATCH_VERSION` is part of the chunk name and of the bundle address, because browsers keep the old files.
  Increase it with each change of the patch.
- The patch looks for exact strings of the 12.4 client. If a string is missing, the client is left unchanged
  and the sign-in page is shown. Update the strings together with the Jellyfin version.
