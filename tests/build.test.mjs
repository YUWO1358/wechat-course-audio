import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, basename } from 'node:path';
import { buildDist } from '../scripts/build.mjs';

async function fixture(t) {
  const parent = await realpath(tmpdir());
  const root = await mkdtemp(join(parent,"course-build [测试] #8% & O'Brien-"));
  t.after(async () => {
    if (dirname(await realpath(root)) !== parent || !basename(root).startsWith('course-build ')) throw Error('Unexpected test location.');
    await rm(root, {recursive:true,force:true,maxRetries:3});
  });
  for (const sub of ['scripts','public','dist']) await mkdir(join(root,sub));
  const old = join(root,'dist','previous.txt');
  await writeFile(old,'previous');
  await writeFile(join(root,'LICENSE'),'test license');
  await writeFile(join(root,'package.json'),'{"version":"1.2.3"}');
  await writeFile(join(root,'public','manifest.json'),'{"version":"1.2.3"}');
  await writeFile(join(root,'public','private-marker.txt'),'ignore');
  await writeFile(join(root,'scripts','extension-layout.json'),JSON.stringify({scripts:['app.js'],public:['manifest.json']}));
  const compile = async dir => {
    await writeFile(join(dir,'app.js'),'/* test */');
    await writeFile(join(dir,'unlisted.js'),'ignore');
  };
  return {root,old,compile};
}

test('扩展构建只写清单中列出的资源，临时脚本和本机额外文件留在包外',async t=>{
  const {root,compile}=await fixture(t);
  const out=await buildDist(root,compile);
  assert.deepEqual((await readdir(out)).sort(),['LICENSE','app.js','manifest.json']);
  assert.ok(!(await readdir(root)).some(f=>f.startsWith('.build-')));
});
test('缺少编译结果、版本不同或切换失败时，旧 dist 保持可用',async t=>{
  const {root,old,compile}=await fixture(t);
  await assert.rejects(buildDist(root,async ()=>{}),/ENOENT/);
  await writeFile(join(root,'package.json'),'{"version":"2.0.0"}');
  await assert.rejects(buildDist(root,compile),/版本不一致/);
  await copyFile(join(root,'public','manifest.json'),join(root,'package.json'));
  await assert.rejects(buildDist(root,compile,async(source,target)=>{
    if (basename(source)==='next') throw Error('locked');
    await rename(source,target);
  }),/locked/);
  assert.equal(await readFile(old,'utf8'),'previous');
  assert.ok(!(await readdir(root)).some(f=>f.startsWith('.build-')));
});
test('若原位置也被占用，保留旧构建备份和新占用者的文件',async t=>{
  const {root,compile}=await fixture(t);
  await assert.rejects(buildDist(root,compile,async(source,target)=>{
    if (basename(source)==='next') {
      await mkdir(target);
      await writeFile(join(target,'unrelated.txt'),'unchanged');
      throw Error('conflict');
    }
    await rename(source,target);
  }),/备份目录/);
  const stage=(await readdir(root)).find(f=>f.startsWith('.build-extension-'));
  assert.equal(await readFile(join(root,stage,'previous','previous.txt'),'utf8'),'previous');
  assert.equal(await readFile(join(root,'dist','unrelated.txt'),'utf8'),'unchanged');
});
