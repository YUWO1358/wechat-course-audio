import { spawnSync } from 'node:child_process';
import { copyFile, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(import.meta.url);
const root = dirname(dirname(here));

// Switch directories only after every required file is present. If a scanner
// or browser holds a lock, restore the previous build before returning.
export async function buildDist(project, compile, move = rename) {
  const base = await realpath(project);
  const output = join(base, 'dist');
  const stage = await mkdtemp(join(base, '.build-extension-'));
  const generated = join(stage, 'compiled');
  const next = join(stage, 'next');
  const previous = join(stage, 'previous');
  let retain = false;
  try {
    const layout = JSON.parse(await readFile(join(base, 'scripts', 'extension-layout.json'), 'utf8'));
    const files = [...layout.scripts, ...layout.public, 'LICENSE'];
    if (!files.includes('manifest.json') || new Set(files.map(f => f.toLowerCase())).size !== files.length ||
        files.some(f => !/^[a-z0-9_-]+(?:\.[a-z0-9]+)?$/i.test(f))) throw Error('扩展文件清单有误。');
    await mkdir(generated);
    await mkdir(next);
    await compile(generated);
    for (const name of files) {
      const dir = layout.scripts.includes(name) ? generated : name === 'LICENSE' ? base : join(base, 'public');
      const file = join(dir, name);
      const stats = await lstat(file);
      if (!stats.isFile() || !stats.size) throw Error('缺少有效的扩展文件 ' + name);
      await copyFile(file, join(next, name));
    }
    const version = async file => JSON.parse(await readFile(file, 'utf8')).version;
    const value = await version(join(next, 'manifest.json'));
    if (!value || value !== await version(join(base, 'package.json'))) throw Error('扩展与项目版本不一致。');
    const prior = await lstat(output).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (prior) {
      if (!prior.isDirectory() || prior.isSymbolicLink() || await realpath(output) !== output)
        throw Error('构建目标不是普通 dist 目录，请先核对。');
      await move(output, previous);
    }
    try {
      await move(next, output);
    } catch (error) {
      if (prior) {
        try { await move(previous, output); }
        catch (rollback) {
          retain = true;
          throw new AggregateError([error, rollback], '未能还原旧构建，请保留备份目录 ' + previous);
        }
      }
      throw error;
    }
    return output;
  } finally {
    if (!retain) {
      if (dirname(stage) !== base || !basename(stage).startsWith('.build-extension-') || await realpath(stage) !== stage)
        throw Error('构建临时目录已变化，请核对。');
      await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    }
  }
}

if (process.argv[1] && await realpath(resolve(process.argv[1])) === await realpath(here)) {
  const output = await buildDist(root, async generated => {
    const compiler = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
    const result = spawnSync(process.execPath, [compiler, '--outDir', generated], {
      cwd: root,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('TypeScript 编译失败。');
  });
  process.stdout.write('扩展已构建到 ' + output + '\n');
}
