import assert from 'node:assert/strict';
import test from 'node:test';
import { authorizeFolder, chooseFolder, folderStatus, prepareNote, writeNote, writeNotePart } from '../dist/notes.js';

const url = 'https://look.tongji.edu.cn/livingroom?course_id=112&sub_id=445&tenant_code=222';
const note = {
  course: '控制原理', title: '控制原理 2026-10-08 第1–2节', url: url + '&from=share#top',
  started: Date.parse('2026-12-12T16:34:56Z'), summary: '介绍了反馈系统。', transcript: '这节课讨论闭环控制。',
};
const path = '控制原理/2026-10-08 第1-2节 控制原理';

test('同济时间式课次可在 Windows 命名，正文保留原始时刻', () => {
  const result = prepareNote({ ...note, title: '控制原理 2026-10-10第08:00:04' });
  assert.equal(result.stem, '2026-10-10 第08-00-04 控制原理');
  assert.match(result.content, /2026-10-10第08:00:04/);
});

test('按标题日期和节次命名，录音时间使用北京时间，链接只保留课次标识', () => {
  const { folder, stem, content } = prepareNote(note);
  assert.equal(`${folder}/${stem}`, path);
  assert.ok(content.includes(`[打开课程回放](${url})`));
  assert.ok(content.includes('2026-12-13 00:34:56（北京时间）'));
  assert.ok(content.includes('## 摘要\n\n介绍了反馈系统。'));
  assert.ok(content.includes('## 转写原文\n\n这节课讨论闭环控制。'));
  assert.equal(prepareNote({ ...note, title: '2025年5月9日 第3节 阶跃响应' }).stem, '2025-05-09 第3节 阶跃响应');
  assert.equal(prepareNote({ ...note, title: '10月8日 第3节' }).stem, '2026-10-08 第3节 控制原理');
  assert.equal(prepareNote({ ...note, title: '2026-02-30' }).stem, '2026-12-13 2026-02-30');
});

test('视频无课程日期时按本地录音日期保存，缺摘要时分段摘录并保留完整原文', () => {
  const transcript = '首先回顾。关键是稳定性。定义如下。比较增益。建立模型。化简公式。讨论阻尼。观察响应。总结结论。下课。';
  const { stem, content } = prepareNote({
    ...note, title: '第三讲 稳定性', url: 'https://youtu.be/Abc_123-XYZ?t=110', summary: '', transcript,
  });
  assert.equal(stem, '2026-12-13 第三讲 稳定性');
  assert.ok(content.includes('https://www.youtube.com/watch?v=Abc_123-XYZ)'));
  assert.ok(content.includes('## 原文要点（插件本地摘录）'));
  assert.ok(content.includes('- 关键是稳定性。') && content.includes('- 总结结论。'));
  assert.ok(content.endsWith(transcript + '\n'));
  assert.match(prepareNote({ ...note, transcript: '' }).content, /未提供转写原文/);
});

test('过滤目录特殊字符、Windows 设备名、HTML 和外部图片语法', () => {
  const { folder, stem, content } = prepareNote({
    ...note, course: 'ＣＯＮ.txt', title: '第 1 节 C/C++ : 例题? *<>|',
    summary: '![图](https://example.invalid/image)\n<script>text</script>',
    transcript: '# 假标题\n[外链](javascript:bad)\n---\n```',
  });
  assert.equal(folder, '_CON.txt');
  assert.doesNotMatch(stem, /[<>:"/\\|?*]/);
  assert.ok(content.includes('&lt;script&gt;text&lt;/script&gt;'));
  assert.ok(content.includes('\\!\\[图\\]') && content.includes('\\[外链\\]'));
  assert.doesNotMatch(content, /<script>|\n# 假标题|\n---|\n```/);
  for (const unsafe of ['..', '../x', 'C:\\private', '//server/share', 'x/../y']) {
    assert.throws(() => prepareNote({ ...note, course: unsafe }));
    assert.throws(() => prepareNote({ ...note, title: unsafe }));
  }
});

test('拒绝空正文和不可信课次，不触发文件夹请求', async () => {
  for (const changes of [
    { summary: '\n', transcript: ' ' }, { course: '' }, { title: '' }, { started: Infinity },
    { url: 'https://look.tongji.edu.cn/' }, { url: url + '&ticket=123' }, { url: 'file:///private' },
  ]) await assert.rejects(writeNote({ ...note, ...changes }), /摘要|课次|课程名/);
});

// A tiny IndexedDB and directory double. Nothing is read from or written to disk.
function environment(t) {
  let stored;
  const oldWindow = globalThis.window;
  const oldDb = globalThis.indexedDB;
  t.after(() => {
    if (oldWindow === undefined) delete globalThis.window;
    else globalThis.window = oldWindow;
    if (oldDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = oldDb;
  });
  globalThis.indexedDB = {
    open() {
      const request = { result: {
        close() {},
        transaction() {
          const tx = { objectStore: () => ({
            put(value) { stored = value; return {}; },
            get() { return { result: stored }; },
          }) };
          queueMicrotask(() => tx.oncomplete());
          return tx;
        },
      } };
      queueMicrotask(() => request.onsuccess());
      return request;
    },
  };
  const files = new Map(), identities = new Map();
  const folder = {
    name: '课程笔记', permission: 'granted', prompts: 0, corrupt: false,
    async isSameEntry(other) { return this === other; },
    async queryPermission({ mode }) {
      assert.equal(mode, 'readwrite');
      return this.permission;
    },
    async requestPermission() {
      this.prompts++;
      if (this.permission === 'prompt') this.permission = 'granted';
      return this.permission;
    },
    async getDirectoryHandle(course, options) {
      assert.ok(!options || options.create);
      assert.equal(this.permission, 'granted');
      return {
        async getFileHandle(name, opts) {
          const key = `${course}/${name}`;
          if (!files.has(key)) {
            if (!opts?.create) throw new DOMException('missing', 'NotFoundError');
            files.set(key, '');
            identities.set(key, Symbol());
          }
          return {
            identity: identities.get(key),
            async isSameEntry(other) { return this.identity === other.identity; },
            async getFile() { return new File([files.get(key)], name, { lastModified: 1 }); },
            async createWritable(options) {
              assert.equal(options.mode, 'exclusive');
              let data = new Blob(options.keepExistingData ? [files.get(key)] : []);
              let offset = 0;
              return {
                async seek(position) { offset = position; },
                async write(value) {
                  const bytes = new Blob([value]);
                  data = new Blob([data.slice(0, offset), bytes, data.slice(offset + bytes.size)]);
                  await folder.afterWrite?.(key);
                },
                async close() { files.set(key, folder.corrupt ? 'partial' : await data.text()); },
                async abort() {},
              };
            },
          };
        },
      };
    },
  };
  globalThis.window = { async showDirectoryPicker(options) {
    assert.deepEqual(options, { mode: 'readwrite' });
    return folder;
  } };
  return { folder, files, identities };
}

test('只在用户操作中选择和重新授权，后台失去写权限时不提示授权、不写文件', async (t) => {
  const { folder, files } = environment(t);
  assert.deepEqual(await folderStatus(), { name: '', writable: false });
  await assert.rejects(writeNote(note), /选择笔记文件夹/);
  assert.equal(await chooseFolder(), '课程笔记');
  globalThis.window = undefined;
  folder.permission = 'prompt';
  assert.deepEqual(await folderStatus(), { name: '课程笔记', writable: false });
  await assert.rejects(writeNote(note), /重新授权/);
  assert.equal(folder.prompts, 0);
  assert.equal(files.size, 0);
  await authorizeFolder();
  assert.equal(folder.prompts, 1);
  assert.deepEqual(await folderStatus(), { name: '课程笔记', writable: true });
  assert.equal(await writeNote(note), path + '.md');
  assert.equal(files.get(path + '.md'), prepareNote(note).content);
});

test('选择被拒绝时保留上次授权，不覆盖已有文件或同时保存的另一份笔记', async (t) => {
  const { files, folder } = environment(t);
  await chooseFolder();
  globalThis.window.showDirectoryPicker = async () => ({ ...folder, name: '其他', permission: 'denied' });
  await assert.rejects(chooseFolder(), /重新授权/);
  assert.equal((await folderStatus()).name, '课程笔记');
  files.set(path + '.md', '原笔记');
  files.set(path + ' (2).md', '');
  const second = { ...note, transcript: '第二次转写' };
  assert.deepEqual(await Promise.all([writeNote(note), writeNote(second)]), [path + ' (3).md', path + ' (4).md']);
  assert.equal(files.get(path + '.md'), '原笔记');
  assert.equal(files.get(path + ' (2).md'), '');
  assert.equal(files.get(path + ' (3).md'), prepareNote(note).content);
  assert.equal(files.get(path + ' (4).md'), prepareNote(second).content);
});

test('回读内容不符时报错，后续保存使用新文件名', async (t) => {
  const { folder, files } = environment(t);
  await chooseFolder();
  folder.corrupt = true;
  await assert.rejects(writeNote(note), /校验失败/);
  folder.corrupt = false;
  assert.equal(await writeNote(note), path + ' (2).md');
  assert.equal(files.get(path + '.md'), 'partial');
});

const first = { index: 1, from: 0, to: 1800.25, final: false };
const second = { index: 2, from: first.to, to: 3600.5, final: false };
const last = { index: 3, from: second.to, to: 4372, final: true };

test('同节分段按视频时间追加，课次信息只写一次，不覆盖同名的单次笔记', async (t) => {
  const { files } = environment(t);
  await chooseFolder();
  const original = await writeNote(note);
  const one = await writeNotePart(note, first);
  assert.deepEqual(one, { path: path + ' (2).md' });
  const prefix = files.get(one.path);
  assert.match(prefix, /## 第 1 段 · 视频 00:00 – 30:00/);
  assert.ok(prefix.includes('### 摘要\n\n介绍了反馈系统。'));
  const two = await writeNotePart({ ...note, url, summary: '', transcript: '重点是误差。' }, second, one);
  const partial = files.get(two.path);
  assert.ok(partial.startsWith(prefix + '\n## 第 2 段 · 视频 30:00 – 1:00:00'));
  assert.ok(partial.includes('### 原文要点（插件本地摘录）\n\n- 重点是误差。'));
  const three = await writeNotePart({ ...note, summary: '阶跃响应。', transcript: '' }, last, two);
  assert.equal(three.path, one.path);
  const content = files.get(three.path);
  assert.ok(content.startsWith(partial + '\n## 第 3 段 · 视频 1:00:00 – 1:12:52（最后一段）'));
  assert.ok(content.includes('阶跃响应。') && content.endsWith('未提供转写原文。\n'));
  for (const marker of ['# 控制原理', '录音开始', '打开课程回放', '最后一段']) {
    assert.equal(content.split(marker).length, 2);
  }
  assert.equal(files.get(original), prepareNote(note).content);
  assert.equal(files.size, 2);
  await assert.rejects(writeNotePart(note, { ...last, index: 4, from: last.to, to: 5000 }, three), /连续录音/);
});

test('段号、时间、课次或凭据不一致时停写，同一凭据不能并发追加两次', async (t) => {
  const { files } = environment(t);
  await chooseFolder();
  for (const changes of [
    { index: 0 }, { index: 1.5 }, { from: -1 }, { from: NaN }, { to: 0 }, { to: Infinity }, { final: 1 },
  ]) await assert.rejects(writeNotePart(note, { ...first, ...changes }), /段号|时间/);
  await assert.rejects(writeNotePart(note, second), /连续录音/);
  assert.equal(files.size, 0);
  const receipt = await writeNotePart(note, first);
  const before = files.get(receipt.path);
  for (const changes of [
    { started: note.started + 1 }, { course: '另一门课程' }, { title: '另一个标题' }, { url: url.replace('445', '446') },
  ]) await assert.rejects(writeNotePart({ ...note, ...changes }, second, receipt), /连续录音/);
  for (const changes of [{ index: 3 }, { from: first.to + 1 }, { from: first.to - 1 }]) {
    await assert.rejects(writeNotePart(note, { ...second, ...changes }, receipt), /连续录音/);
  }
  await assert.rejects(writeNotePart(note, second, { ...receipt }), /连续录音/);
  assert.equal(files.get(receipt.path), before);
  const [saved, repeated] = await Promise.allSettled([
    writeNotePart(note, second, receipt), writeNotePart(note, second, receipt),
  ]);
  assert.equal(saved.status, 'fulfilled');
  assert.equal(repeated.status, 'rejected');
  assert.equal(files.get(receipt.path).split('## 第 2 段').length, 2);
});

test('权限失效、同名目录切换或同名文件替换时不新建或覆盖文件', async (t) => {
  const { files, folder, identities } = environment(t);
  await chooseFolder();
  const receipt = await writeNotePart(note, first);
  const before = files.get(receipt.path);
  folder.permission = 'prompt';
  await assert.rejects(writeNotePart(note, second, receipt), /重新授权/);
  assert.equal(folder.prompts, 0);
  folder.permission = 'granted';
  globalThis.window.showDirectoryPicker = async () => ({ ...folder });
  await chooseFolder();
  await assert.rejects(writeNotePart(note, second, receipt), /文件夹已切换/);
  globalThis.window.showDirectoryPicker = async () => folder;
  await chooseFolder();
  identities.set(receipt.path, Symbol());
  await assert.rejects(writeNotePart(note, second, receipt), /替换/);
  assert.equal(files.get(receipt.path), before);
  files.delete(receipt.path);
  await assert.rejects(writeNotePart(note, second, receipt), /移动/);
  assert.equal(files.size, 0);
});

test('同长度、同修改时间的用户编辑及写入期间的改动都会保留', async (t) => {
  const { files, folder } = environment(t);
  await chooseFolder();
  const receipt = await writeNotePart(note, first);
  const before = files.get(receipt.path);
  const edited = before.replace('反馈系统', '闭环系统');
  assert.notEqual(before, edited);
  files.set(receipt.path, edited);
  await assert.rejects(writeNotePart(note, second, receipt), /修改/);
  assert.equal(files.get(receipt.path), edited);
  files.set(receipt.path, before);
  folder.afterWrite = key => files.set(key, edited);
  await assert.rejects(writeNotePart(note, second, receipt), /修改/);
  assert.equal(files.get(receipt.path), edited);
  assert.equal(files.size, 1);
});

test('每次追加都须回读校验，写入失败不可将损坏的笔记视作成功', async (t) => {
  const { folder, files } = environment(t);
  await chooseFolder();
  const receipt = await writeNotePart(note, first);
  folder.corrupt = true;
  await assert.rejects(writeNotePart(note, second, receipt), /校验失败/);
  assert.equal(files.get(receipt.path), 'partial');
  folder.corrupt = false;
  await assert.rejects(writeNotePart(note, second, receipt), /修改/);
  const retry = await writeNotePart(note, first);
  assert.equal(retry.path, path + ' (2).md');
});
