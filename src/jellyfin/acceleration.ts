import { RUNTIME } from '../runtime/manifest.ts';
import { IS_WINDOWS } from '../state.ts';

const TEST_TIMEOUT_MS = 15_000;
const RENDER_NODE = '/dev/dri/renderD128';
const TEST_INPUT = ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-frames:v', '30'];

export type Acceleration = 'nvenc' | 'qsv' | 'vaapi' | 'amf' | 'none';

const LINUX_TESTS: [Acceleration, string[]][] = [
  ['nvenc', [...TEST_INPUT, '-c:v', 'h264_nvenc']],
  [
    'qsv',
    [
      '-init_hw_device', `vaapi=va:${RENDER_NODE}`,
      '-init_hw_device', 'qsv=hw@va',
      '-filter_hw_device', 'hw',
      ...TEST_INPUT,
      '-vf', 'format=nv12,hwupload=extra_hw_frames=64',
      '-c:v', 'h264_qsv',
    ],
  ],
  ['vaapi', ['-vaapi_device', RENDER_NODE, ...TEST_INPUT, '-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi']],
];

const WINDOWS_TESTS: [Acceleration, string[]][] = [
  ['nvenc', [...TEST_INPUT, '-c:v', 'h264_nvenc']],
  ['qsv', ['-init_hw_device', 'qsv=hw', ...TEST_INPUT, '-c:v', 'h264_qsv']],
  ['amf', [...TEST_INPUT, '-c:v', 'h264_amf']],
];

/** Listed encoders may still fail, so each one encodes a short test clip. */
export async function detectAcceleration(): Promise<Acceleration> {
  for (const [name, args] of IS_WINDOWS ? WINDOWS_TESTS : LINUX_TESTS) {
    const child = Bun.spawn([RUNTIME.ffmpeg, '-hide_banner', '-v', 'error', ...args, '-f', 'null', '-'], {
      stdin: 'ignore',
      stdout: 'ignore',
      stderr: 'ignore',
      timeout: TEST_TIMEOUT_MS,
      windowsHide: true,
    });
    if ((await child.exited) === 0) {
      return name;
    }
  }

  return 'none';
}
