import { formatTime, progressUrl } from './progress.js';

export interface LessonNote {
  course: string;
  title: string;
  url: string;
  started: number;
  summary: string;
  transcript: string;
}

export interface NoteReceipt {
  readonly path: string;
}

interface Part {
  index: number;
  from: number;
  to: number;
  final: boolean;
  interrupted?: boolean;
  standalone?: boolean;
}

const access = { mode: 'readwrite' } as const;
const writeOptions = { mode: 'exclusive', keepExistingData: true } as const;
interface Folder extends FileSystemDirectoryHandle {
  queryPermission(options: typeof access): Promise<PermissionState>;
  requestPermission(options: typeof access): Promise<PermissionState>;
}

// IndexedDB can clone a directory handle between the options page and the worker.
// Only the handle is retained here, never the transcript or summary.
function directory(save?: Folder): Promise<Folder | undefined> {
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error('无法读取或保存笔记目录，请重新选择文件夹。'));
    const open = indexedDB.open('courseNotes', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('settings');
    open.onerror = failed;
    open.onsuccess = () => {
      const db = open.result;
      try {
        const tx = db.transaction('settings', save ? 'readwrite' : 'readonly');
        const store = tx.objectStore('settings');
        const request = save ? store.put(save, 'folder') : store.get('folder');
        tx.onabort = failed;
        tx.oncomplete = () => resolve(save ?? request.result);
      } catch {
        failed();
      } finally {
        db.close();
      }
    };
  });
}

const selectFolder = '请先在设备设置中选择笔记文件夹。';
const grantAccess = '请在设备设置中重新授权笔记文件夹。';

export async function folderStatus(): Promise<{ name: string; writable: boolean }> {
  const folder = await directory();
  if (!folder) return { name: '', writable: false };
  return { name: folder.name, writable: await folder.queryPermission(access) === 'granted' };
}

// Only called from user gestures in the options page. The worker never opens a prompt.
async function requestAccess(folder: Folder): Promise<void> {
  if (await folder.queryPermission(access) !== 'granted'
    && await folder.requestPermission(access) !== 'granted') throw new Error(grantAccess);
}

export async function chooseFolder(): Promise<string> {
  const picker = window as Window & { showDirectoryPicker?: (options: typeof access) => Promise<Folder> };
  if (!picker.showDirectoryPicker) throw new Error('请使用支持选择本地文件夹的 Chrome 或 Edge。');
  const folder = await picker.showDirectoryPicker(access);
  await requestAccess(folder);
  await directory(folder);
  return folder.name;
}

export async function authorizeFolder(): Promise<void> {
  const folder = await directory();
  if (!folder) throw new Error(selectFolder);
  await requestAccess(folder);
}

function segment(name: string, limit: number): string {
  const normalized = name.normalize('NFKC');
  if (/^(?:[a-z]:[\\/]|[\\/])|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(normalized)) {
    throw new Error('课程名和标题不能是文件路径。');
  }
  const part = normalized.replace(/[\x00-\x1f\x7f-\x9f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit).replace(/[\ud800-\udbff]$/, '').replace(/^[ .]+|[ .]+$/g, '');
  if (!part) throw new Error('请填写有效的课程名和标题。');
  return /^(?:con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$) *(?:\.|$)/i.test(part) ? '_' + part : part;
}

function markdown(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/[\\`*_\[\]#!~|$]/g, '\\$&')
    .replace(/^([+-]|=)/gm, '\\$1').replace(/^(\d+)([.)])/gm, '$1\\$2');
}

function excerpts(transcript: string): string {
  const sentences = [...new Set(transcript.split(/(?<=[。！？；!?;])|(?<=\.)\s+|\n+/)
    .map((s) => s.trim()).filter(Boolean))];
  const count = Math.min(5, sentences.length);
  const lines = [];
  // Sample across the whole lecture, preferring statements of the main point.
  for (let i = 0; i < count; i++) {
    const group = sentences.slice(Math.floor(i * sentences.length / count),
      Math.floor((i + 1) * sentences.length / count));
    const sentence = group.find((s) => /重点|关键|定义|结论|因此|总结|in summary|therefore/i.test(s))
      ?? group.find((s) => s.length >= 12) ?? group[0];
    lines.push('- ' + markdown(sentence.length > 180 ? sentence.slice(0, 179).replace(/[\ud800-\udbff]$/, '') + '…' : sentence));
  }
  return lines.join('\n');
}

function lessonDate(title: string, fallback: string): { date: string; matched: string } {
  const match = /(?<!\d)(?:(\d{4})[-/.年](\d{1,2})[-/.月]|(\d{1,2})[月/])(\d{1,2})日?(?!\d)/.exec(title);
  if (match) {
    const year = match[1] || fallback.slice(0, 4);
    const date = [year, (match[2] || match[3]).padStart(2, '0'), match[4].padStart(2, '0')].join('-');
    const parsed = new Date(date);
    if (Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date)) return { date, matched: match[0] };
  }
  return { date: fallback, matched: '' };
}

export function lessonFile(note: Pick<LessonNote, 'course' | 'title' | 'started'>) {
  const title = note.title.replace(/\s+/g, ' ').trim();
  const course = note.course.replace(/\s+/g, ' ').trim();
  const folder = segment(course, 60);
  const started = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
  }).format(note.started);
  const { date, matched } = lessonDate(title, started.slice(0, 10));
  const period = /第\s*(?:[\d一二三四五六七八九十百零]+(?:\s*[-–—~至]\s*\d+)?\s*[节讲]|(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)/.exec(title)?.[0] ?? '';
  const topic = segment(title.replace(matched, '').replace(period, '').trim() || course, 86);
  const stem = [date, period.replace(/\s/g, '').replace(/[–—~至:]/g, '-').slice(0, 16), topic].filter(Boolean).join(' ');
  return { folder, stem, title, course, date, started };
}

export function renderNote(note: LessonNote, part?: Part): { folder: string; stem: string; content: string } {
  const url = progressUrl(note?.url);
  if (!url || typeof note.course !== 'string' || typeof note.title !== 'string' || !note.title.trim()
    || !Number.isSafeInteger(note.started) || note.started <= 0 || !Number.isFinite(new Date(note.started).getTime())) {
    throw new Error('请先选择有效的同济课次、B 站或 YouTube 视频。');
  }
  const clean = (value: string) => typeof value !== 'string' ? '' :
    value.replace(/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/g, ' ').split(/\r\n?|\n/).map((line) => line.trim()).join('\n').trim();
  const transcript = clean(note.transcript);
  const summary = clean(note.summary);
  if (!transcript && !summary) throw new Error('摘要和转写原文不能同时为空。');
  const { folder, stem, title, course, date, started } = lessonFile(note);
  const header = !part || part.index === 1 || part.standalone ? [
    '# ' + markdown(title),
    `- 课程　${markdown(course)}\n- 课程日期　${date}\n- 录音开始　${started}（北京时间）\n- [打开课程回放](${url})`,
  ] : [];
  if (part) {
    const range = `${formatTime(part.from)} – ${formatTime(part.to)}`;
    const mark = part.interrupted ? '（中断前，非整节）' : part.final ? '（最后一段）' : '';
    header.push(`## 第 ${part.index} 段 · 视频 ${range}${mark}`);
  }
  const level = part ? '### ' : '## ';
  const content = [
    ...header,
    level + (summary ? '摘要' : '原文要点（插件本地摘录）'),
    summary ? markdown(summary) : excerpts(transcript),
    level + '转写原文',
    transcript ? markdown(transcript) : '未提供转写原文。',
  ].join('\n\n') + '\n';
  return { folder, stem, content };
}

export function prepareNote(note: LessonNote): { folder: string; stem: string; content: string } {
  return renderNote(note);
}

async function writableFolder(): Promise<Folder> {
  const root = await directory();
  if (!root) throw new Error(selectFolder);
  if (await root.queryPermission(access) !== 'granted') throw new Error(grantAccess);
  return root;
}

async function verify(file: FileSystemFileHandle, content: string) {
  const saved = await file.getFile();
  const bytes = await saved.arrayBuffer();
  if (new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) !== content) {
    throw new Error('笔记写入后校验失败，请检查文件夹。');
  }
  return { bytes, modified: saved.lastModified };
}

async function save({ folder, stem, content }: ReturnType<typeof prepareNote>) {
  const root = await writableFolder();
  const dir = await root.getDirectoryHandle(folder, { create: true });
  for (let index = 1; index <= 100; index++) {
    const name = stem + (index === 1 ? '' : ` (${index})`) + '.md';
    try {
      await dir.getFileHandle(name);
      continue; // Even a zero-byte file belongs to the user.
    } catch (error) {
      if (error instanceof DOMException && error.name === 'TypeMismatchError') continue;
      if (!(error instanceof DOMException && error.name === 'NotFoundError')) throw error;
    }
    const file = await dir.getFileHandle(name, { create: true });
    const writer = await file.createWritable(writeOptions);
    try {
      // The path may have been filled by another app since the existence check.
      if ((await file.getFile()).size !== 0) {
        await writer.abort();
        continue;
      }
      await writer.write(content);
      if ((await file.getFile()).size !== 0) {
        await writer.abort();
        continue;
      }
      await writer.close();
    } catch (error) {
      await writer.abort().catch(() => undefined);
      throw error;
    }
    return { root, file, name, path: `${folder}/${name}`, saved: await verify(file, content) };
  }
  throw new Error('已有太多同名笔记，请更改课程标题后重试。');
}

// Serialise saves from simultaneous tabs, including on browsers without exclusive writers.
let pending = Promise.resolve();
async function serialize<T>(task: () => Promise<T>): Promise<T> {
  const result = pending.then(task);
  pending = result.then(() => undefined, () => undefined);
  try {
    return await result;
  } catch (error) {
    if (error instanceof DOMException) {
      if (error.name === 'NotAllowedError') throw new Error(grantAccess);
      throw new Error('笔记未能保存，请检查文件夹位置、写入权限和可用空间。');
    }
    throw error;
  }
}

export async function writeNote(note: LessonNote): Promise<string> {
  const prepared = prepareNote(note);
  return serialize(async () => (await save(prepared)).path);
}

// Only the original, unconsumed receipt can authorise the next segment.
// Do not retain a File snapshot (or any note text) between recordings.
interface Continuation {
  root: Folder;
  file: FileSystemFileHandle;
  name: string;
  lesson: string;
  index: number;
  to: number;
  size: number;
  modified: number;
  digest: Uint8Array;
}
const continuations = new WeakMap<NoteReceipt, Continuation>();
const changedNote = '分段笔记已被修改、移动或替换，已停止续写。';

async function digest(data: ArrayBuffer): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', data));
}

async function currentFile(folder: string, previous: Continuation): Promise<FileSystemFileHandle> {
  const root = await writableFolder();
  if (!await root.isSameEntry(previous.root)) throw new Error('笔记文件夹已切换，已停止续写。');
  try {
    const dir = await root.getDirectoryHandle(folder);
    const file = await dir.getFileHandle(previous.name);
    if (!await file.isSameEntry(previous.file)) throw new Error(changedNote);
    return file;
  } catch (error) {
    if (error instanceof DOMException && ['NotFoundError', 'TypeMismatchError'].includes(error.name)) {
      throw new Error(changedNote);
    }
    throw error;
  }
}

async function unchanged(file: FileSystemFileHandle, previous: Continuation): Promise<ArrayBuffer> {
  const current = await file.getFile();
  if (current.size !== previous.size || current.lastModified !== previous.modified) throw new Error(changedNote);
  const bytes = await current.arrayBuffer();
  if ((await digest(bytes)).some((value, i) => value !== previous.digest[i])) throw new Error(changedNote);
  return bytes;
}

async function append({ folder, content }: ReturnType<typeof prepareNote>, previous: Continuation) {
  const file = await currentFile(folder, previous);
  const writer = await file.createWritable(writeOptions);
  let expected: string;
  try {
    const bytes = await unchanged(file, previous);
    const suffix = '\n' + content;
    expected = new TextDecoder().decode(bytes) + suffix;
    await writer.seek(bytes.byteLength);
    await writer.write(suffix);
    // An external editor or the settings page can still act while the
    // browser is writing to its temporary file. Recheck before committing.
    await unchanged(await currentFile(folder, previous), previous);
    await writer.close();
  } catch (error) {
    await writer.abort().catch(() => undefined);
    throw error;
  }
  return { root: previous.root, file, name: previous.name, path: `${folder}/${previous.name}`,
    saved: await verify(file, expected) };
}

export async function writeNotePart(note: LessonNote, part: Part, previous?: NoteReceipt): Promise<NoteReceipt> {
  const { index, from, to, final } = part;
  if (!Number.isSafeInteger(index) || index < 1 || !Number.isFinite(from) || from < 0
    || !Number.isFinite(to) || to <= from || typeof final !== 'boolean') throw new Error('录音段号或视频时间无效。');
  const prepared = renderNote(note, part);
  const lesson = JSON.stringify([note.course, note.title, progressUrl(note.url), note.started]);
  return serialize(async () => {
    const last = previous && continuations.get(previous);
    if (previous ? !last || last.lesson !== lesson || index !== last.index + 1 || from !== last.to : index !== 1) {
      throw new Error('无法确认是同一节课的连续录音，已停止续写。');
    }
    const { root, file, name, path, saved } = last ? await append(prepared, last) : await save(prepared);
    if (previous) continuations.delete(previous);
    const receipt = Object.freeze({ path });
    if (!final) continuations.set(receipt, {
      root, file, name, lesson, index, to, size: saved.bytes.byteLength, modified: saved.modified,
      digest: await digest(saved.bytes),
    });
    return receipt;
  });
}
