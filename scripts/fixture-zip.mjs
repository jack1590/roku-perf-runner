// The fixture channel (test/fixtures/channel) as a zip, for the live scripts.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withBsprof } from 'roku-perf';

/** `profiler`: add roku-perf's profiler keys. `slow`: each focus change does 100 times the work. */
export function fixtureZip({ profiler = false, slow = false } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'rpr-'));
  try {
    cpSync('test/fixtures/channel', dir, { recursive: true });
    if (profiler) {
      const manifest = path.join(dir, 'manifest');
      writeFileSync(manifest, withBsprof(readFileSync(manifest, 'utf8')));
    }
    if (slow) {
      const scene = path.join(dir, 'components', 'FixtureScene.xml');
      const xml = readFileSync(scene, 'utf8');
      if (!xml.includes('for i = 1 to 2000\n')) throw new Error('FixtureScene.xml changed: update the slow variant');
      writeFileSync(scene, xml.replace('for i = 1 to 2000\n', 'for i = 1 to 200000\n'));
    }
    execFileSync('zip', ['-qr', path.join(dir, 'channel.zip'), 'manifest', 'source', 'components'], { cwd: dir });
    return readFileSync(path.join(dir, 'channel.zip'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
