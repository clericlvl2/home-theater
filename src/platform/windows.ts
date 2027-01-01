import type { Platform } from './index.ts';

const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_VALUE = 'HomeTheater';

const SHORTCUT_SCRIPT = `
$shell = New-Object -ComObject WScript.Shell
$link = $shell.CreateShortcut((Join-Path ([Environment]::GetFolderPath('Programs')) 'Home Theater.lnk'))
$link.TargetPath = $env:HOME_THEATER_EXECUTABLE
$link.IconLocation = $env:HOME_THEATER_ICON
$link.Save()
`;

const PICK_FOLDER_SCRIPT = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Windows.Forms
$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true }
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
if ($dialog.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($dialog.SelectedPath) }
`;

export async function runPowerShell(script: string, env: Record<string, string> = {}): Promise<string> {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = Bun.spawn(['powershell', '-NoProfile', '-STA', '-EncodedCommand', encoded], {
    env: { ...process.env, ...env },
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'ignore',
    windowsHide: true,
  });
  const output = await new Response(child.stdout).text();
  await child.exited;

  return output;
}

/** Runs a console program without a window. Returns its exit code. */
function runHidden(command: string[]): Promise<number> {
  return Bun.spawn(command, { stdin: 'ignore', stdout: 'ignore', stderr: 'ignore', windowsHide: true }).exited;
}

async function runChecked(command: string[]): Promise<void> {
  const code = await runHidden(command);
  if (code !== 0) {
    throw new Error(`${command[0]} stopped with code ${code}`);
  }
}

export const windows: Platform = {
  canPickFolder: true,
  async openBrowser(url) {
    await Bun.$`rundll32 url.dll,FileProtocolHandler ${url}`.quiet().nothrow();
  },
  async pickFolder() {
    return (await runPowerShell(PICK_FOLDER_SCRIPT)).trim() || null;
  },
  async hideDirectory(path) {
    await runChecked(['attrib', '+h', path]);
  },
  async installShortcut(executable, icon) {
    await runPowerShell(SHORTCUT_SCRIPT, { HOME_THEATER_EXECUTABLE: executable, HOME_THEATER_ICON: icon });
  },
  async removeShortcut() {},
  async setAutostart(executable, _icon, isEnabled) {
    if (isEnabled) {
      const command = `"${executable}" --no-browser`;
      await runChecked(['reg', 'add', RUN_KEY, '/v', RUN_VALUE, '/t', 'REG_SZ', '/d', command, '/f']);
    } else {
      await runHidden(['reg', 'delete', RUN_KEY, '/v', RUN_VALUE, '/f']);
    }
  },
  async hasAutostart() {
    return (await runHidden(['reg', 'query', RUN_KEY, '/v', RUN_VALUE])) === 0;
  },
};
