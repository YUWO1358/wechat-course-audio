// Use physical, verified audio intervals for coverage. Course playheads and
// summary generation are deliberately independent of these intervals.
const round = n => Math.round(n * 1000) / 1000;
const validTime = n => Number.isFinite(n) && n >= 0 && n <= 134216;
const fullDate = /(?:^|\D)(20\d{2})[-./年](\d\d?)[-./月](\d\d?)(?:日|\D|$)/;

export function term(title) {
  const date = fullDate.exec(title);
  if (!date) return '学期未标明';
  const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]);
  const check = new Date(year, month - 1, day);
  if (check.getMonth() !== month - 1 || check.getDate() !== day) return '学期未标明';
  const first = month >= 8 ? year : year - 1;
  return first + '–' + (first + 1) + (month >= 8 || month === 1 ? ' 秋季' : ' 春季');
}

export function gapsFor(clips, duration) {
  const known = validTime(duration) && duration > 0;
  const ranges = clips.filter(r => r.valid && validTime(r.from) && validTime(r.to) && r.from < r.to)
    .sort((a, b) => a.from - b.from || b.to - a.to);
  let cursor = 0;
  const missing = [];
  for (const { from, to } of ranges) {
    if (known && from >= duration) break;
    if (from > cursor + .05) missing.push({ from: round(cursor), to: round(from) });
    cursor = Math.max(cursor, to);
  }
  // Old hand-checked inventories round their final timestamp to seconds.
  const tolerance = ranges.some(r => r.legacy && r.to === cursor) ? 1 : .05;
  if (!known || !ranges.length || duration - cursor > tolerance)
    missing.push({ from: round(cursor), to: known ? round(duration) : null });
  return missing;
}

// A background player records duration in its WAV receipt without changing
// the course playhead. Use the same evidence when reporting and merging.
function lessonMaterial(lesson, clips) {
  const matches = clips.filter(c => c.lessonId === lesson.lessonId);
  const duration = lesson.duration || matches.find(c => c.valid && c.duration)?.duration || 0;
  const spans = matches.filter(c => c.valid && (!c.duration || Math.abs(duration - c.duration) <= 2));
  return { duration, spans, invalidParts: matches.length - spans.length };
}

export function assess(lessons, data, devices = 'unknown') {
  const { clips = [], files = [], issues = [], unmatched = 0 } = data;
  const rows = lessons.map(lesson => {
    const { duration, spans, invalidParts } = lessonMaterial(lesson, clips);
    const gaps = gapsFor(spans, duration);
    const has = kind => !gapsFor(spans.filter(c => c[kind]), duration).length;
    const recordingComplete = gaps.length === 0;
    const original = lesson.legacy && files.find(f => f.group === '复习笔记' && f.name === lesson.stem + ' · 复习.md');
    const title = lesson.lessonId.slice(0, 10);
    const latest = (group, prefix) => files.filter(f => f.group === group && f.name.includes(prefix + title))
      .sort((a,b) => b.modified.localeCompare(a.modified))[0];
    const review = latest('复习笔记', ' · 课堂复习 '), fullText = latest('转录原文', ' · 完整转录 ');
    const transcript = has('hasTranscript') && (!!fullText || spans.every(c => c.legacy));
    const wechat = !gapsFor(spans.filter(c => c.hasWechat ?? c.hasTranscript), duration).length;
    const local = has('hasLocal');
    const localParts = spans.filter(c=>c.hasLocal).length;
    const localPending = spans.filter(c=>!c.hasLocal && !(c.hasWechat ?? c.hasTranscript)).length;
    const summary = has('hasSummary');
    const warnings = spans.filter(c => c.zeroSeconds >= 1).length;
    return { lessonId: lesson.lessonId, title: lesson.title, date: lesson.date, duration, recordingComplete, summary, transcript,
      transcriptAvailable: has('hasTranscript'), review: recordingComplete && !!(review || original && spans.every(c => c.legacy)),
      wechat, local, localParts, localPending, localReview:spans.reduce((n,c)=>n+(c.localReview || 0),0),
      warnings, verifiedParts: spans.length, invalidParts, gaps,
      integrity: !recordingComplete ? 'incomplete' : warnings ? 'checkSilence' : 'passed' };
  });
  const count = key => rows.filter(r => r[key]).length;
  const recorded = count('recordingComplete');
  const index = files.some(f => f.group === '复习笔记' && /^(?:00 自动复习索引|00 考试与复习索引)/.test(f.name));
  return {
    total: rows.length, recorded, summaries: count('summary'), transcripts: count('transcript'), notes: count('review'),
    wechatTranscripts: count('wechat'), localTranscripts: count('local'),
    localPending: rows.reduce((n,r)=>n+r.localPending,0),
    missingRanges: rows.reduce((s,r) => s + r.gaps.length, 0),
    unknownDuration: rows.filter(row => !row.duration).length,
    integrity: recorded < rows.length ? 'incomplete' : issues.length || rows.some(r => r.warnings) ? 'review' : 'passed',
    unassignedAudio: unmatched, index, devices, issues, lessons: rows
  };
}

export function time(seconds) {
  if (!validTime(seconds)) return '待确认';
  const t = Math.floor(seconds);
  return [Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60].map(n => String(n).padStart(2, '0')).join(':');
}

export function estimate(lessons, index = 0, position = 0, ranges = []) {
  const lengths = lessons.map(item => item.duration).filter(s => validTime(s) && s > 0);
  const average = lengths.length && lengths.reduce((a,b) => a+b, 0) / lengths.length;
  let seconds = 0, inferred = 0;
  for (let i = index; i < lessons.length; i++) {
    const last = lessons[i].duration || average;
    for (const gap of ranges[i] || [{ from: 0, to: null }]) {
      if (gap.to == null && !lessons[i].duration) inferred++;
      const end = gap.to ?? last;
      if (!end) return { seconds: null, inferred };
      seconds += Math.max(0, end - Math.max(gap.from, i === index ? position : 0));
    }
  }
  return { seconds: Math.ceil(seconds), inferred };
}

// Undo exactly the escaping used by renderNote. Preserve equations,
// ordered examples and punctuation in the separate plain-text transcript.
export const plain = value => String(value || '').replace(/^\\([+=-])/gm, '$1').replace(/^(\d+)\\([.)])/gm, '$1$2')
  .replace(/\\([\\\[\]#!~$|*_\x60])/g, '$1').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const md = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
  .replace(/[\\\[\]#!~|*_$\x60]/g, '\\$&').replace(/[\r\n]+/g, ' ');
const pathPart = name => encodeURIComponent(name).replaceAll('(', '%28').replaceAll(')', '%29');
const link = (label, relative, name) => '[' + md(label) + '](' + relative + pathPart(name) + ')';
const cleanText = raw => plain(raw).replace(/^\s*[#>*•-]+\s*/gm, '').trim();

const themes = [
  ['必考点（明确提及）', /必考|一定会考|一定要考|考试必出|必出题|肯定会考/],
  ['反复强调的知识点', /反复(?:讲|强调|提)|再(?:次|三)强调|多次强调|强调过|一再提醒|务必掌握/],
  ['易错点', /易错|容易(?:出错|错|弄混|混淆|忽略)|不要混|误区|切忌|不能混|常犯|容易漏/],
  ['常考点与考试范围', /常考|往年考|考试范围|考试重点|考过|经常考|高频考|期末考/],
  ['公式与适用条件', /公式|代入|等于|比例|适用条件|参数范围|[\p{L}\d]\s*[=≈≤≥∝]/u],
  ['例题与解题思路', /例题|举例|为例|个例子|这道题|解题|解法|第一步|第二步|求解|计算步骤|已知条件/]
];

// Ground every highlight in one named part. No language model, uploaded
// content, or unsupported claim that a topic is definitely on the exam.
export function highlights(clips) {
  const entries = themes.map(([label]) => ({ label, rows: [] }));
  const unique = new Map();
  const add = (index, value) => {
    const list = entries[index].rows;
    if (list.length < 12 && !list.some(existing => existing.text === value.text)) list.push(value);
  };
  for (const c of clips) {
    for (const [kind, raw] of [['转录',c.transcript],['摘要',c.summary]]) {
      if (!raw) continue;
      const lines = cleanText(raw).split(/(?<=[。！？；!?])|\n/);
      let offset = 0;
      for (const line of lines) {
        const match = /^\s*\[(\d\d):(\d\d):(\d\d)\]/.exec(line);
        if (match) offset = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
        const text = line.replace(/^\s*\[[^\]]{1,30}\]\s*/, '').trim().slice(0, 300);
        if (text.length < 5) continue;
        const value = { text, kind:kind==='转录' && c.localSource ? '本地转写' : kind, clip: c, offset: offset < c.audioSeconds ? offset : 0 };
        themes.forEach(([, rule], i) => {
          if (i === 0 && /不|没|未必|并非|是否|不代表|可能|大概|[?？]/.test(text)) return;
          if (rule.test(text)) add(i, value);
        });
        const key = text.replace(/[\s\p{P}]/gu,'');
        if (key.length < 9) continue;
        if (unique.has(key) && unique.get(key).clip.audioId !== c.audioId) add(1, { ...value, repeated: unique.get(key) });
        else unique.set(key, value);
      }
    }
  }
  return entries;
}

function listen(clip, offset = 0) {
  const label = time(clip.from) + (offset ? ' · 段内 ' + time(offset) : '');
  return clip.file ? '[' + label + '](../音频/' + pathPart(clip.file) + (offset ? '#t=' + offset : '') + ')' : label;
}

export function renderStudy(lesson, material) {
  const { duration, spans } = lessonMaterial(lesson, material);
  const clips = spans.sort((a,b) => a.from - b.from || a.to - b.to);
  const id = lesson.lessonId.slice(0, 10);
  const available = clips.filter(c => c.transcript?.trim() && c.hasTranscript);
  const full = available.length > 0 && !gapsFor(available, duration).length;
  const text = available.length ? { group: '转录原文', name: lesson.stem + (full ? ' · 完整转录 ' : ' · 分段转录 ') + id + '.txt',
    content: [lesson.title, full ? '按已核对的视频区间合并，各段原文保留。' : '部分区间尚无转录，按现有分段保存。',
      ...available.map(c => '视频 ' + time(c.from) + ' – ' + time(c.to) + '　音频 ' + c.file +
        (c.localSource ? '　来源 本地转写 · Qwen3-ASR' : '　来源 微信原文') + '\n\n' +
        (c.legacy || c.localSource ? c.transcript : plain(c.transcript)))].join('\n\n') } : null;
  const localClips = clips.filter(c=>c.hasLocal && c.localText);
  const local = localClips.length ? {group:'转录原文', name:lesson.stem+' · 本地转写 '+id+'.txt',
    content:[lesson.title, '本地转写 · Qwen3-ASR 0.6B　方括号内为各 WAV 的段内时间。',
      ...localClips.map(c=>'视频 '+time(c.from)+' – '+time(c.to)+'　音频 '+c.file+'\n\n'+c.localText)].join('\n\n')} : null;
  const note = transcriptName => {
    const lines = ['# ' + md(lesson.title), '仅摘录有出处的课堂内容。时间指向对应音频，公式和术语请结合回听核对。'];
    if (transcriptName) lines.push(link(full ? '完整转录' : '分段转录', '../转录原文/', transcriptName));
    for (const { label, rows } of highlights(clips)) {
      lines.push('## ' + label);
      lines.push(rows.length ? rows.map(r => '- ' + md(r.text) + '　' + r.kind + ' ' + listen(r.clip, r.offset) +
        (r.repeated ? '，另见 ' + listen(r.repeated.clip, r.repeated.offset) : '')).join('\n') : '现有文字中未找到明确依据。');
    }
    lines.push('## 分段回听与课堂摘要');
    clips.forEach(c => {
      lines.push('### ' + listen(c) + ' – ' + time(c.to));
      lines.push(c.hasSummary && c.summary ? cleanText(c.summary).split(/\n/).filter(Boolean).map(s => md(s)).join('\n\n') :
        c.localSource ? '本段使用本地转写。' : '微信摘要待补。');
      if (!c.hasTranscript) lines.push('本段转录待补。');
    });
    return { group: '复习笔记', name: lesson.stem + ' · 课堂复习 ' + id + '.md', content: lines.join('\n\n') };
  };
  return { text, local, note: clips.some(c => c.hasSummary || c.hasTranscript) ? note : null };
}

export function renderIndex(title, report, documents) {
  const lines = ['# ' + md(title) + ' · 考试与复习索引',
    '录制 ' + report.recorded + ' / ' + report.total + ' 讲　完整转录 ' + report.transcripts + ' 讲　课堂复习 ' + report.notes + ' 讲',
    '按授课顺序整理。进入课堂复习可查看必考点依据、反复强调的知识点、易错点和回听链接。'];
  report.lessons.forEach((r,i) => {
    lines.push('## ' + (i + 1) + ' · ' + md(r.title));
    const files = documents.get(r.lessonId);
    lines.push([r.recordingComplete ? '音频已覆盖' : '音频待补', r.summary ? '微信摘要已齐' : r.local ? '本地稿已齐' : '微信摘要待补',
      r.transcript ? '转录已齐' : '转录待补', files?.note ? link('课堂复习', '', files.note) : '复习笔记待补',
      files?.text ? link('查看转录', '../转录原文/', files.text) : ''].filter(Boolean).join('　'));
    if (r.gaps.length) lines.push('待录区间　' + r.gaps.map(g => time(g.from) + ' – ' + (g.to == null ? '课程结束' : time(g.to))).join('、'));
  });
  return lines.join('\n\n');
}
