# Home Theater

A launcher and control page for a local [Jellyfin](https://jellyfin.org) 12.4 media server on Windows and
Linux (x64). A single executable that downloads Jellyfin and ffmpeg, configures the server and builds the
library from one folder.

## Installation

1. Download the executable from [Releases](../../releases).
2. Run it. The control page opens at `http://127.0.0.1:8097`.
   - Windows: the executable is unsigned, SmartScreen requires "More info" → "Run anyway". The firewall
     must allow `jellyfin` on private networks.
   - Linux: `chmod +x home-theater-linux-x64`.
3. Set the media folder. The control page then shows the library address for other devices.

Requirements: 5 GB of disk space; internet access for the first run and for metadata.

## Operation

| | |
|---|---|
| Library | `http://<LAN address>:8096`, or the next free port |
| Control page | `http://127.0.0.1:8097`, local access only |
| Data, Windows | `%LOCALAPPDATA%\home-theater` |
| Data, Linux | `~/.local/share/home-theater` |
| Viewer account | `home`, no password |
| Admin account | `admin`, password in `state.json`, key `adminPassword`; sign out of `home` first |

- The folder is scanned every 60 seconds. A new file is added once it has been unmodified for 2 minutes.
- Source files are not modified. The library consists of hard links in the `_HomeTheater` subfolder. On file
  systems without hard links (exFAT) the folder is connected directly, as one mixed library.
- Titles are parsed from file names and matched against TMDB. Matches and metadata are edited in the Catalog
  tab.
- Transcoding uses NVENC, QSV, VAAPI or AMF if available, otherwise the CPU.
- Port 8096 must not be exposed to the internet: the viewer account has no password.

## Build

Requires [Bun](https://bun.sh) 1.3.11.

```sh
bun install
bun run build
```

Output: `dist/`. Pushing a `v*` tag creates a GitHub release.

## License

[MIT](LICENSE). This product uses the TMDB API but is not endorsed or certified by TMDB.
