import { lessonFile } from './lib/notes.js';
import { lessonId } from './desk-control.js?v=0.4.0.18';
import { assess, renderStudy, renderIndex } from './study.js?v=0.4.0.18';

const tag = row => lessonFile({ course: row.group, title: row.title, started: row.updated || Date.now() });

export function studyLibrary({ call, all, groups, groupKey, vault }) {
  const query = async items => {
    if (!vault()) throw new Error('请先在设置中选择课程库。');
    if (!items?.length || items.some(i => groupKey(i) !== groupKey(items[0]))) throw new Error('请一次选择一个教学班。');
    const original = vault(), course = items[0].group, key = groupKey(items[0]);
    const { folder } = tag(items[0]);
    const homonyms = new Map();
    for (const row of all().values()) {
      if (row.group !== course) continue;
      const stem = tag(row).stem;
      homonyms.set(stem, (homonyms.get(stem) || 0) + 1);
    }
    const lessons = await Promise.all(items.map(async item => {
      const { stem, date } = tag(item);
      const legacy = homonyms.get(stem) === 1 && /20\d\d[-./年]\d\d?[-./月]\d\d?/.test(item.title);
      return { lessonId: await lessonId(item.url), title: item.title, date: legacy ? date : '', stem, legacy,
        duration: Number.isFinite(item.duration) ? item.duration : 0 };
    }));
    const verify = () => {
      if (vault() !== original || !items.every(item => all().get(item.url) === item))
        throw new Error('课次或文件夹已变化，请刷新后再试。');
    };
    verify();
    const [data, devices] = await Promise.all([call('studyInventory', { folder, lessons }), call('deviceState')]);
    verify();
    const report = { course, ...assess(lessons, data, devices) };
    const indexKey = (await lessonId(key)).slice(0, 10);
    report.index = data.files.some(f => f.group === '复习笔记' &&
      (f.name.startsWith('00 自动复习索引 ' + indexKey) || f.name === '00 考试与复习索引.md' && lessons.every(l => l.legacy)));
    return { verify, report, folder, lessons, data, indexKey, reload:()=>query(items) };
  };
  const report = async items => (await query(items)).report;
  const remap = async (items, { requireVerified = false } = {}) => {
    const byId = new Map();
    for (const key of new Set(items.map(groupKey))) {
      const group = groups().get(key);
      if (!group) throw new Error('课次已变化，请重新核对。');
      const status = await report(group);
      if (status.issues.length) throw new Error('有录制记录无法读取，请先核对课程报告。');
      if (requireVerified && status.unassignedAudio) throw new Error('存在未归入课次的原音，请先核对课程报告。');
      for (const row of status.lessons) byId.set(row.lessonId, row);
    }
    const entries = await Promise.all(items.map(async item => {
      const id = await lessonId(item.url);
      const state = byId.get(id);
      if (!state) throw new Error('找不到课次。');
      if (requireVerified && (state.invalidParts || state.warnings)) throw new Error('已有原音需复核，请先核对课程报告。');
      return { item, id, gaps: state.gaps, duration: state.duration };
    }));
    const todo = entries.filter(e => e.gaps.length);
    return { items: todo.map(e => e.item), ids: todo.map(e => e.id),
      ranges: todo.map(e => e.gaps), durations: todo.map(e => e.duration), skipped: items.length - todo.length };
  };
  const compose = async (items, target = null) => {
    const { lessons, verify, folder, data, indexKey } = await query(items);
    const documents = new Map();
    const write = async output => {
      verify();
      const name = await call('writeStudy', { ...output, folder });
      verify();
      return name;
    };
    for (const lesson of lessons) {
      const suffix = lesson.lessonId.slice(0, 10);
      const existing = (group, marker) => data.files.filter(f => f.group === group && f.name.includes(marker + suffix))
        .sort((a,b) => b.modified.localeCompare(a.modified))[0]?.name;
      const doc = { note: existing('复习笔记', ' · 课堂复习 '), text: existing('转录原文', ' · 完整转录 ') };
      if (lesson.legacy) {
        doc.note ||= data.files.find(f => f.group === '复习笔记' && f.name === lesson.stem + ' · 复习.md')?.name;
        doc.text ||= data.files.find(f => f.group === '转录原文' && f.name === lesson.stem + ' · 转录.txt')?.name;
      }
      documents.set(lesson.lessonId, doc);
      if (target && lesson.lessonId !== target || !data.clips.some(c => c.valid && c.lessonId === lesson.lessonId)) continue;
      verify();
      const material = await call('studyInventory', { folder, lessons: [lesson], details: true });
      const files = renderStudy(lesson, material.clips);
      if (files.local) await write(files.local);
      if (files.text) doc.text = await write(files.text);
      if (files.note) doc.note = await write(files.note(doc.text));
    }
    const status = await report(items);
    await write({ name: '00 自动复习索引 ' + indexKey + '.md', group: '复习笔记', content: renderIndex(status.course, status, documents) });
    status.index = true;
    return status;
  };
  // Queue index writes when recording and independent transcription finish
  // at the same time. Re-query after the previous write has committed.
  let writing = Promise.resolve();
  const rebuild = (...args) => {
    const job = writing.then(()=>compose(...args));
    writing = job.catch(()=>{});
    return job;
  };
  return { query, report, remap, rebuild };
}
