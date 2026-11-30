import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = fileURLToPath(new URL('../../', import.meta.url));

export async function testDirectory(t) {
  const root = path.join(projectRoot, '.tmp');
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, 'test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

export function position(cascadeId, overrides = {}) {
  return {
    cascadeId, isAtBottom: false, stepIndex: 42, offsetFromViewportTop: -12,
    scrollTop: 350, scrollHeight: 2100, clientHeight: 350, scrollRatio: 0.2,
    updatedAt: 1000, ...overrides,
  };
}
