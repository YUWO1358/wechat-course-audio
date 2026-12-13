import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { parseCourse, scanTongji } from '../dist/courses.js';
import { sameLesson } from '../dist/playback.js';

const site = 'https://look.tongji.edu.cn';
const lesson = `${site}/livingroom?course_id=112&sub_id=445&tenant_code=222`;
const nextLesson = `${site}/livingroom?course_id=112&sub_id=446&tenant_code=222`;
const video = 'Abc_123-XYZ';
const watch = `https://www.youtube.com/watch?v=${video}`;

test('同济课程链接保留站内路由、课程参数和片段，去除跟踪参数', () => {
  const page = `${site}/index.html?term=1&utm_source=share#/course/replay?id=9&spm=abc&lessonId=3`;
  const expected = { title: '信号与系统 第三讲', url: `${site}/index.html?term=1#/course/replay?id=9&lessonId=3` };
  assert.deepEqual(parseCourse(page, '  信号与系统\n 第三讲 '), expected);
  assert.deepEqual(parseCourse(expected.url, expected.title), expected);
  assert.equal(parseCourse(`${site}/lecture/7`).url, `${site}/lecture/7`);
});

test('同济 livingroom 链接保留完整课次，参数顺序和跟踪参数不影响匹配', () => {
  assert.deepEqual(parseCourse(lesson, '2026-10-08'), { title: '2026-10-08', url: lesson });
  assert.equal(sameLesson(`${site}/livingroom?tenant_code=222&sub_id=445&course_id=112`, lesson), true);
  assert.equal(sameLesson(`${lesson}&utm_x=share`, lesson), true);
  assert.equal(sameLesson(nextLesson, lesson), false);
  assert.equal(sameLesson(lesson.replace('tenant_code=222', 'tenant_code=223'), lesson), false);
  assert.equal(sameLesson(lesson.replace('course_id=112', 'course_id=113'), lesson), false);
});

test('拒绝非目标站、登录、凭据、跳转、操作链接和媒体文件', () => {
  for (const link of [
    '', '/course/7', 'javascript:alert(1)', 'http://look.tongji.edu.cn/course/7',
    'https://user:pass@look.tongji.edu.cn/course/7', `${site}.example/course/7`,
    `${site}:8443/course/7`, `${site}/login`, `${site}/#/logout`, `${site}/cas/auth`,
    `${site}/#/course?access_token=abc`, `${site}/?ticket=abc#/lecture/1`,
    `${site}/#token=abc`, `${site}/?%74oken=abc`, `${site}/?redirect_uri=/course/1`,
    `${site}/#/course?session_id=abc`, `${site}/#/course?sign=abc`, `${site}/#/course?key=abc`,
    `${site}/course/delete?id=2`, `${site}/course/video.m3u8`, `${site}/#/play?x=https%3A%2F%2Fexample.com`,
    `${site}/#/course/%zz`, `${site}/%256cogin`,
  ]) assert.equal(parseCourse(link), null, link);
});

test('YouTube 普通、移动、短视频和分享链接只保留视频与时间点', () => {
  for (const link of [
    `${watch}&si=abc&list=PLtest&index=3`, `https://m.youtube.com/watch?v=${video}`,
    `https://youtube.com/shorts/${video}?feature=share`, `https://youtu.be/${video}?si=abc`,
  ]) assert.deepEqual(parseCourse(link, '视频课'), { title: '视频课', url: watch });
  assert.equal(parseCourse(`${watch}&t=1h2m3s`).url, `${watch}&t=1h2m3s`);
  assert.equal(parseCourse(`https://youtu.be/${video}?start=75`).url, `${watch}&t=75`);
  assert.equal(parseCourse(`${watch}&t=invalid`).url, watch);
  for (const link of [
    'https://www.youtube.com/watch?v=short', `https://youtu.be/${video}/extra`,
    'https://www.youtube.com/playlist?list=PLtest', `https://youtube.com.example/watch?v=${video}`,
    `https://user@www.youtube.com/watch?v=${video}`, `https://www.youtube.com/channel/${video}`,
  ]) assert.equal(parseCourse(link), null, link);
});

test('同济扫描函数可独立注入，只返回可见的同站课程链接并去重', () => {
  const link = (innerText, attrs, visible = true, nav = false) => ({
    innerText, getAttribute: (key) => attrs[key] ?? null, checkVisibility: () => visible, closest: () => nav,
  });
  const nodes = [
    link('2026-10-08', { href: lesson }),
    link('2026-10-15', { 'data-url': nextLesson }),
    link('高等数学', { href: '/course/1' }),
    link('重复课程', { href: `${site}/course/1` }),
    link('第三讲', { 'data-href': '#/replay/3' }),
    link('课堂回放', { 'data-url': 'detail?id=4' }),
    link('隐藏课程', { href: '/course/hidden' }, false),
    link('导航课程', { href: '/course/nav' }, true, true),
    link('我的课程', { href: '/courses' }),
    link('回放', { href: '/login?next=course' }),
    link('回放', { href: '/course?id=7&ticket=abc' }),
    link('回放', { href: 'https://example.com/video' }),
    link('回放', { href: 'javascript:void(0)' }),
    link('回放', { href: '/%zz' }),
    link('公告', { href: '/notice' }),
  ];
  const scan = (href) => runInNewContext(`(${scanTongji.toString()})()`, {
    URL, location: new URL(href), document: { baseURI: href, querySelector: () => null, querySelectorAll: () => nodes },
  });
  assert.deepEqual(structuredClone(scan(`${site}/list`)), [
    { title: '2026-10-08', url: lesson },
    { title: '2026-10-15', url: nextLesson },
    { title: '高等数学', url: `${site}/course/1` },
    { title: '第三讲', url: `${site}/list#/replay/3` },
    { title: '课堂回放', url: `${site}/detail?id=4` },
  ]);
  assert.equal(scan(`${site}/login`).length, 0);
  assert.equal(scan('https://example.com/').length, 0);
});
