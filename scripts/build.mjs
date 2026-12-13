import { spawnSync } from 'node:child_process';
import { cp, mkdtemp, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = join(root, 'dist');
const staged = await mkdtemp(join(root, '.build-'));

try {
  const compiler = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const result = spawnSync(process.execPath, [compiler, '--outDir', staged], {
    cwd: root,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error('TypeScript 编译失败。');

  await cp(join(root, 'public'), staged, { recursive: true });
  await cp(join(root, 'LICENSE'), join(staged, 'LICENSE'));
  await rm(output, { recursive: true, force: true });
  await rename(staged, output);
  process.stdout.write(`扩展已构建到 ${output}\n`);
} finally {
  await rm(staged, { recursive: true, force: true });
}
