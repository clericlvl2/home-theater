# Home Theater

A launcher and control page for a local [Jellyfin](https://jellyfin.org) 12.4 media server on Windows and
Linux (x64). A single executable that downloads Jellyfin and ffmpeg, configures the server and builds the
library from one folder.

## Installation

1. Download the file for the system from [Releases](../../releases).
   - Windows: `home-theater-windows-x64.exe`.
   - Ubuntu, Debian: `home-theater-linux-x64.deb`.
   - Other Linux distributions: `home-theater-linux-x64`.
2. Run it. The control page opens at `http://127.0.0.1:8097`.
   - Windows: the executable is unsigned, SmartScreen requires "More info" → "Run anyway". The firewall
     must allow `jellyfin` on private networks.
   - Ubuntu, Debian: open the package with a double click and install it, or run
     `sudo apt install ./home-theater-linux-x64.deb`. Then open Home Theater from the applications menu.
   - Other Linux distributions: a browser saves files without the permission to run them. In the folder of the file:

     ```sh
     chmod +x home-theater-linux-x64
     ./home-theater-linux-x64
     ```

3. Set the media folder. The control page then shows the library address for other devices.
4. Open the library address on the other devices. The library uses HTTP: a phone browser may warn that the
   connection is not secure; choose the option to continue to the site.

To update, run the new file: it stops the installed version and replaces it. On Ubuntu and Debian, install the new
package and open Home Theater from the menu. The data is kept.

Requirements: 5 GB of disk space; internet access for the first run and for metadata.

## Operation

| | |
|---|---|
| Library | `http://<LAN address>:8096`, or the next free port |
| Control page | `http://127.0.0.1:8097`, this computer only |
| Data, Windows | `%LOCALAPPDATA%\home-theater` |
| Data, Linux | `~/.local/share/home-theater` |
| Viewer account | `home`, no password |
| Admin account | `admin`, password in `state.json`, key `adminPassword`; sign out of `home` first |

- The folder is scanned every 60 seconds, a large folder less often, at least every 10 minutes. A new file is
  added once it has been unmodified for 2 minutes.
- Source files are not modified. The library consists of hard links in the `_HomeTheater` subfolder. On file
  systems without hard links (exFAT) the folder is connected directly, as one mixed library.
- Titles are parsed from file names and matched against TMDB. Matches and metadata are edited in the Catalog
  tab.
- A moved or renamed video keeps its match, edits and watch history. This requires hard links.
- After a change of the media folder, videos with the same path inside it keep them too.
- Transcoding uses NVENC, QSV, VAAPI or AMF if available, otherwise the CPU.
- Port 8096 must not be exposed to the internet: the viewer account has no password.
- The control page has no password. Other users of the same computer can open it and change the settings.

## Removal

1. On the control page, open Settings, turn off "Start with the computer" and select "Turn off the server".
2. Delete the `_HomeTheater` subfolder of the media folder. It is hidden on Windows. It contains only links;
   the source files stay.
3. Delete the data folder and the shortcuts:

| | Windows | Linux |
|---|---|---|
| Data | `%LOCALAPPDATA%\home-theater` | `~/.local/share/home-theater` |
| Menu shortcut | `%APPDATA%\Microsoft\Windows\Start Menu\Programs\Home Theater.lnk` | `~/.local/share/applications/home-theater.desktop` |

   The package has no menu shortcut in the home directory.

4. Delete the downloaded executable. On Ubuntu and Debian, remove the package: `sudo apt remove home-theater`.

The data folder contains the server, the accounts, the matches and the watch history.

## Build

Requires [Bun](https://bun.sh) 1.3.11.

```sh
bun install
bun run build
bun run build-deb # Linux, needs dpkg-deb
```

Output: an executable for the current system in `dist/`. The Windows executable can only be built on Windows.
Pushing a `v*` tag creates a GitHub pre-release with both executables and the package. The tag must be `v` and the
version from `package.json`, and its commit must be on `main`.

## License

[MIT](LICENSE). This product uses the TMDB API but is not endorsed or certified by TMDB.
