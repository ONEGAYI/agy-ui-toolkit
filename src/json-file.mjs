import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export async function readJsonFile(filePath, { fallback, decode = (value) => value, repair = true, rewrite }) {
  let text;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return fallback();
    throw error;
  }
  let decoded;
  let corrupt = false;
  try {
    decoded = decode(JSON.parse(text.replace(/^\uFEFF/, '')), () => { corrupt = true; });
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
    corrupt = true;
    decoded = fallback();
  }
  if (corrupt && repair) {
    await rename(filePath, filePath + '.corrupt.' + Date.now());
    await rewrite?.(decoded);
  }
  return decoded;
}

export async function writeJsonAtomically(filePath, value) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  // 同目录 rename 不跨卷，读者始终看见一份完整的 JSON。
  const temporary = path.join(dir, '.' + path.basename(filePath) + '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, filePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}
