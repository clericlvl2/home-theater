# Home Theater

Turns a folder of movies and series into a streaming library for your home network. Runs on Windows
and Linux, plays in any browser. Powered by [Jellyfin](https://jellyfin.org), which it downloads and
sets up itself.

## Install

1. Download the file for your system from [Releases](../../releases) and run it.
   - Windows: the file is unsigned, so choose "More info" → "Run anyway". Allow private networks if the
     firewall asks.
   - Linux: run `chmod +x home-theater-linux-x64` first.
2. Pick a folder and press Start.
3. Open the link or scan the QR code on another device. In the Jellyfin TV app, sign in as `home` with no
   password.

Requires an x64 processor, 5 GB of free space and internet access for setup, descriptions and posters.

## Good to know

- Your files are never changed. The library is a `_HomeTheater` subfolder of hard links that takes no extra
  space. Drives without hard links, such as exFAT, get a single list.
- New files appear within a few minutes; deleted ones disappear.
- Fix a wrong or missing match in the Catalog tab.
- Do not forward port 8096 to the internet: `home` has no password.
- To change Jellyfin settings, sign out and sign in as `admin`. The password is `adminPassword` in
  `state.json`, stored in `%LOCALAPPDATA%\home-theater` or `~/.local/share/home-theater`.

## Build

Requires [Bun](https://bun.sh) 1.3.11.

```sh
bun install
bun run build
```

A `v*` tag publishes a release.

## License

[MIT](LICENSE). This product uses the TMDB API but is not endorsed or certified by TMDB.
