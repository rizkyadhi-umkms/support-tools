import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Rebuild the downloadable artifact after editing extension sources. Requires zip.
const root = fileURLToPath(new URL('../', import.meta.url));
const temporary = await mkdtemp(join(tmpdir(), 'nobu-inquiry-package-'));
try {
  const archive = join(temporary, 'nobu-inquiry-extension.zip');
  execFileSync('zip', ['-X', archive,
    'nobu-inquiry/manifest.json', 'nobu-inquiry/background.js', 'nobu-inquiry/content.js',
  ], { cwd: join(root, 'extension'), stdio: 'inherit' });
  await mkdir(join(root, 'downloads'), { recursive: true });
  await rename(archive, join(root, 'downloads', 'nobu-inquiry-extension.zip'));
} finally {
  await rm(temporary, { recursive: true, force: true });
}
