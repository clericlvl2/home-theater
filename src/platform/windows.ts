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

async function runPowerShell(script: string, env: Record<string, string> = {}): Promise<string> {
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

export const windows: Platform = {
  canPickFolder: true,
  async openBrowser(url) {
    await Bun.$`rundll32 url.dll,FileProtocolHandler ${url}`.quiet().nothrow();
  },
  async pickFolder() {
    return (await runPowerShell(PICK_FOLDER_SCRIPT)).trim() || null;
  },
  async hideDirectory(path) {
    await Bun.$`attrib +h ${path}`.quiet();
  },
  async installShortcut(executable, icon) {
    await runPowerShell(SHORTCUT_SCRIPT, { HOME_THEATER_EXECUTABLE: executable, HOME_THEATER_ICON: icon });
  },
  async setAutostart(executable, _icon, isEnabled) {
    if (isEnabled) {
      await Bun.$`reg add ${RUN_KEY} /v ${RUN_VALUE} /t REG_SZ /d ${`"${executable}" --no-browser`} /f`.quiet();
    } else {
      await Bun.$`reg delete ${RUN_KEY} /v ${RUN_VALUE} /f`.quiet().nothrow();
    }
  },
  async hasAutostart() {
    const result = await Bun.$`reg query ${RUN_KEY} /v ${RUN_VALUE}`.quiet().nothrow();

    return result.exitCode === 0;
  },
};
