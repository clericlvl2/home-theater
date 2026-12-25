# Contributing

## Checks

```sh
bun run type-check
bun run check-comments
```

The release workflow runs only the type check.

## Comments

- One line, 76 characters or less, including the comment marks.
- Above a function, starts with a verb: "Copies the app, because the downloaded file may be deleted."
- Uses plain words and full sentences.
- Is written only if the code does not show the reason or a limitation.
- Anything longer is documentation and belongs in this file.

## Automatic sign-in

`src/runtime/signIn.ts` patches the Jellyfin web client.

- The viewer account is signed in once per browser tab. After signing out, the sign-in page is shown, which
  allows signing in as `admin`.
- The patched chunk has a new file name, because browsers cache the original one.
- The patch looks for exact strings of the 12.4 client. If a string is missing, the client is left unchanged
  and the sign-in page is shown. Update the strings together with the Jellyfin version.
