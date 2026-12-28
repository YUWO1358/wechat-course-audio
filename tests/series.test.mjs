import assert from 'node:assert/strict';
import test from 'node:test';
import { biliSeries, biliTitle, courseName, findSeries, lessonKey } from '../dist/series.js';

const home = 'https://look.tongji.edu.cn/';
const subject = '工程热力学与传热学';

test('同济的时间式课次保留秒数，按原课程归档，同日不同时间不合并', () => {
  const a = { ...video(subject, 1), title: subject + ' 2026-10-10第08:00:04' };
  const b = { ...video(subject, 2), title: subject + ' 2026-10-10第08:00:05' };
  const c = { ...video(subject, 3), title: subject + ' 2026-10-10第8节' };
  assert.equal(courseName(a), subject);
  assert.notEqual(lessonKey(a), lessonKey(b));
  assert.notEqual(lessonKey(a), lessonKey(c));
  assert.deepEqual(findSeries('热工学', [b, a])[0].lessons, [a, b]);
});

test('B 站只组合同一视频的普通分 P，不混入定点收藏或同名视频', () => {
  const url = 'https://www.bilibili.com/video/BV1ab411c7de/';
  const current = { title: '演示课_哔哩哔哩_bilibili', url: url + '?p=2' };
  const rows = [
    { title: 'P10 例题', url: url + '?p=10' }, { title: '第一讲', url },
    { title: '演示课', url: url.replace('ab', 'cd') },
    { title: '重点回看', url: url + '?p=2&t=42' }, { title: 'P2 · 复习', url: current.url },
  ];
  const groups = biliSeries('', rows, current);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, '演示课');
  assert.deepEqual(groups[0].lessons.map(biliTitle), ['P1 · 第一讲', 'P2 · 复习', 'P10 · 例题']);
  assert.equal(biliSeries('P10', rows, current).length, 1);
  assert.equal(biliSeries('重点回看', rows, current).length, 0);
  assert.equal(biliSeries('', [rows[0], rows[0], rows[2], rows[3]], current).length, 0);
});
function video(title, subId, courseId = 11, tenant = 23) {
  return { title, url: home + 'livingroom?course_id=' + courseId + '&sub_id=' + subId + '&tenant_code=' + tenant };
}
function card(title, kind, name = subject, url = home, day) {
  return { title, url, card: { kind, name, key: kind + ':' + title, doc: 'source', tabId: 7, day } };
}

test('热工学匹配指定别名，模糊搜索保留不同课程，不自动合为一组', () => {
  const courses = [subject, '热工学', '热工基础', '统计热力学', '机械振动']
    .map((name, i) => video(name + '2026-10-05第3-4节', i, i + 1));
  const names = (query) => findSeries(query, courses).map((group) => group.name);
  assert.deepEqual(names(' 热　工学 '), [subject, '热工学', '热工基础']);
  assert.deepEqual(names('热力学'), [subject, '统计热力学']);
  assert.deepEqual(names('机械'), ['机械振动']);
  assert.deepEqual(names(''), []);
  assert.deepEqual(names('电路'), []);
});

test('年月日、节次数字升序，空格、中文日期、不同横线不影响同一课次识别', () => {
  const first = video('机械振动2026-12-11第3-4节', 1);
  const next = video('机械振动 2026-12-11 第11–12节', 2);
  const last = video('机械振动 2027年1月8日 第1-2节', 3);
  const duplicate = card('机械振动 2026年12月11日 第 3 至 4 节', 'catalogue', '机械振动', last.url);
  const input = Object.freeze([last, duplicate, next, first]);
  assert.equal(lessonKey(first), lessonKey(duplicate));
  assert.notEqual(lessonKey(next), lessonKey(first));
  assert.deepEqual(findSeries('机械振动', input), [{ name: '机械振动', lessons: [first, next, last] }]);
});

test('目录卡片共享父页面，按每节课识别并优先保留已知直链', () => {
  const second = video(subject + ' 2026-10-12第3-4节', 2);
  const first = card(subject + ' 2026-10-05第3-4节', 'catalogue', subject, second.url);
  const same = card(subject + '2026-10-12第3-4节', 'catalogue', subject, second.url);
  const recent = card(subject + ' 2026-10-05第3–4节', 'recent');
  const reordered = { ...second, url: home + 'livingroom?tenant_code=23&sub_id=2&course_id=11&utm_source=x' };
  assert.deepEqual(findSeries('热工学', [first, same, recent, second, reordered]),
    [{ name: subject, lessons: [first, second] }]);
});

test('周课表用卡片课名、月日和时间，匹配到有节次的记录时不重复排入', () => {
  const monday = video(subject + ' 2026-12-28第3-4节', 2);
  const same = card('12/28 周一 ' + subject + ' 10:00', 'week', subject, home, '12-28');
  const morning = card('01/04 周一 ' + subject + ' 8:00', 'week', subject, home, '01-04');
  const afternoon = card('01/04 周一 ' + subject + ' 14:00', 'week', subject, home, '01-04');
  assert.deepEqual(findSeries('热工学', [afternoon, same, monday, morning, morning]),
    [{ name: subject, lessons: [monday, morning, afternoon] }]);
});

test('同名不同班级或租户分组，归属不明的首页卡片不编入任何已知班级', () => {
  const a = video(subject, 1);
  const b = video(subject, 1, 12);
  const c = video(subject, 1, 11, 24);
  const unknown = card(subject + ' 2026-12-18第3-4节', 'recent');
  assert.deepEqual(findSeries('热工学', [unknown, a, b, c]).map((g) => g.lessons), [[a], [b], [c]]);
  assert.deepEqual(findSeries('热工学', [unknown]), [{ name: subject, lessons: [unknown] }]);
});

test('缺少日期时按完整课次 URL 或卡片 key 区分，不以同名覆盖不同 sub_id', () => {
  const a = video(subject, 1);
  const b = video(subject, 2);
  const unknown = card('暂无时间', 'catalogue', subject, a.url);
  assert.equal(lessonKey(a), a.url);
  assert.equal(lessonKey(unknown), unknown.card.key);
  assert.notEqual(lessonKey(a), lessonKey(b));
  assert.deepEqual(findSeries('热工学', [a, b, unknown, a])[0].lessons, [a, b, unknown]);
});

test('不把目录、登录、非同济链接或无明确课名的项目纳入队列', () => {
  const a = video(subject, 1);
  const urls = [home, home + 'login', home + 'course/list', home + 'livingroom?course_id=11',
    a.url + '&sub_id=2', a.url + '&ticket=abc', 'https://www.youtube.com/watch?v=Abc_123-XYZ'];
  assert.deepEqual(findSeries('热工学', [
    ...urls.map((url) => ({ title: subject, url })),
    card(subject, 'catalogue'), card(subject, 'recent', subject, home + 'login'),
    video(subject + '目录', 2), video('2026-12-11第3-4节', 3),
  ]), []);
});
