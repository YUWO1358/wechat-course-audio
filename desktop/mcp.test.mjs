import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { makeDeskControl, lessonId } from './ui/desk-control.js';

const version = readFileSync(new URL('CourseDesk.csproj', import.meta.url), 'utf8').match(/<Version>([^<]+)/)[1];
const exe = fileURLToPath(new URL('bin/v' + version + '/CourseDesk.exe', import.meta.url));
const modern = { _meta: {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'desktop-test', version: '1' }
} };
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const exchange = (...frames) => roundTrip('--mcp', frames);
function roundTrip(mode, frames) {
  const child = spawnSync(exe, [mode], {
    input: frames.map(f => typeof f === 'string' ? f : JSON.stringify(f)).join('\n') + '\n',
    encoding: 'utf8', timeout: 12000, windowsHide: true
  });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  return child.stdout.trim().split('\n').map(line => JSON.parse(line));
}

// No real vault or user profile is needed. All invalid tool calls must fail
// before the local workbench is opened.
test('legacy handshake, modern discovery and read-only tool schema over stdio', () => {
  const frames = exchange(rpc(1, 'initialize', { protocolVersion: '2025-11-25' }),
    rpc(undefined, 'notifications/initialized'), rpc(2, 'tools/list'),
    rpc('version', 'server/discover', modern), rpc(4, 'tools/list', modern), rpc(5, 'ping'));
  assert.deepEqual(frames.map(r => r.id), [1, 2, 'version', 4, 5]);
  const [init, legacy, info, current, pong] = frames.map(f => f.result);
  assert.equal(init.protocolVersion, '2025-11-25');
  assert.equal(init.serverInfo.name, 'course-desk');
  assert.equal(init.serverInfo.version, version);
  assert.match(init.instructions, /只读/);
  assert.ok(info.supportedVersions.includes('2026-07-28'));
  assert.equal(info.instructions, init.instructions);
  assert.equal(info._meta['io.modelcontextprotocol/serverInfo'].version, version);
  for (const catalog of [info, current]) {
    assert.equal(catalog.ttlMs, 0);
    assert.equal(catalog.cacheScope, 'private');
  }
  assert.equal(legacy.ttlMs, undefined);
  assert.equal(current.resultType, 'complete');
  assert.deepEqual(current.tools, legacy.tools);
  assert.deepEqual(current.tools.map(t => t.name).sort(),
    ['list_courses', 'list_exports', 'mcp_status', 'queue_progress', 'recording_status']);
  for (const t of current.tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    assert.equal(t.annotations.openWorldHint, false);
    assert.equal(t.inputSchema.additionalProperties, false);
    assert.deepEqual(t.inputSchema.required, t.name === 'list_exports' ? ['course'] : []);
  }
  assert.deepEqual(pong, {});
});

test('modern clients can discover and call both entry points without a WebView or recording session', () => {
  for (const mode of ['--mcp', '--mcp-control']) {
    const [info, catalog, check, legacy] = roundTrip(mode, [rpc(1, 'server/discover', modern), rpc(2, 'tools/list', modern),
      rpc(3, 'tools/call', { ...modern, name: 'mcp_status' }), rpc(4, 'tools/call', { name: 'mcp_status', arguments: {} })])
      .map(f => f.result);
    assert.equal(info.resultType, 'complete');
    assert.equal(check.resultType, 'complete');
    assert.equal(check.isError, false);
    assert.equal(check.ttlMs, undefined);
    assert.equal(check.structuredContent.version, version);
    assert.equal(check.structuredContent.mode, mode === '--mcp' ? 'read_only' : 'control');
    assert.equal(check.structuredContent.toolCount, catalog.tools.length);
    assert.deepEqual(JSON.parse(check.content[0].text), legacy.structuredContent);
    assert.doesNotMatch(JSON.stringify(check), /https?:|[A-Z]:\\\\/);
    if (mode === '--mcp-control') assert.match(info.instructions, /prepare_recording.*start_recording.*wait_for_recording/);
  }
});

test('control requires the separate entry point, validates exact shapes and never exposes a raw bridge', () => {
  const invalid = [
    ['transcribe_course', { course: '同济', path: 'input.wav' }],
    ['transcribe_course', { course: '同济', scope: 'everything' }],
    ['transcribe_course', { course: '同济', install: true }],
    ['transcribe_course', { course: '同济', lessonIds: [] }],
    ['transcribe_course', { course: '同济', lessonIds: ['X'] }],
    ['transcribe_course', { course: '同济', lessonIds: ['a'.repeat(32),'a'.repeat(32)] }],
    ['transcribe_course', { course: '同济', lessonIds: ['a'.repeat(32)], scope: 'all', home: 'D:' }],
    ['control_transcription', { jobId:'b'.repeat(32), operation:'delete' }],
    ['control_transcription', { jobId:'badid', operation:'resume' }],
    ['wait_for_transcription', { taskId:'a'.repeat(32) }],
    ['wait_for_transcription', {jobId:'a'.repeat(32),timeoutSeconds:31}],
    ['prepare_recording', { source:'course',course:'同济',mode:'local',backupAudio:false }],
    ['prepare_recording', { source:'selection',mode:'hybrid',fromStart:true }],
    ['course_report', { course: 'https://not-allowed.invalid' }],
    ['rebuild_notes', { course: '材料力学', path: 'C:\\' }],
    ['cancel_recording', { taskId: 'anything' }], ['resume_recording', {}],
    ['pause_recording', { taskId: 'a'.repeat(32), force: true }],
    ['prepare_recording', { source: 'selection', mode: 'study', backupAudio: false }],
    ['prepare_recording', { source: 'selection', mode: 'study', fromStart: true }],
    ['wait_for_action', { actionId: 'a'.repeat(32), until: 'ended' }],
    ['wait_for_action', { actionId: 'a'.repeat(32), timeoutSeconds: 0 }],
    ['wait_for_recording', { taskId: 'a'.repeat(32), timeoutSeconds: 31 }],
    ['wait_for_recording', { taskId: 'a'.repeat(32), until: 'stop' }],
    ['wait_for_recording', { actionId: 'a'.repeat(32) }],
    ['prepare_recording', { source: 'current', course: 'a' }],
    ['prepare_recording', { source: 'selection', lessonIds: ['a'.repeat(32)] }],
    ['prepare_recording', { source: 'selection', splitMinutes: 15 }],
    ['prepare_recording', { source: 'selection', saveNotes: false, splitMinutes: 30 }],
    ['prepare_recording', { source: 'resume', fromStart: true }],
    ['prepare_recording', { source: 'resume', rewindTo: -1 }],
    ['prepare_recording', { source: 'current', rewindTo: 10 }],
    ['prepare_recording', { source: 'lessons', mode: 'audio', lessonIds: ['a'.repeat(32)], fromStart: true }],
    ['start_recording', {}], ['stop_recording', { taskId: 'b'.repeat(32), force: true }],
    ['prepare_recording', { source: 'lessons', lessonIds: ['a'.repeat(32), 'a'.repeat(32)] }],
    ['prepare_recording', { source: 'course', course: 'x', backupAudio: 1 }],
    ['prepare_recording', { source: 'course', course: 'x', lessonIds: [] }],
    ['prepare_recording', { source: 'resume', course: 'x' }],
    ['prepare_recording', { source: 'lessons', lessonIds: [] }],
    ['prepare_recording', { source: 'resume', mode: 'audio' }],
    ['prepare_recording', { source: 'lessons', mode: 'audio', lessonIds: ['a'.repeat(32)], saveNotes: true }],
    ['prepare_recording', { source: 'lessons', mode: 'audio', lessonIds: ['a','b','c'].map(c => c.repeat(32)) }],
    ['open_course', { platform: 'tongji', lessonId: 'a'.repeat(32) }],
    ['open_course', { platform: 'https://not-allowed.invalid' }], ['open_workbench', { path: 'a' }],
    ['desk_status', { script: 1 }], ['route', {}], ['run', { script: 'a' }], ['cancel', {}],
    ['check_recorder', { record: true }], ['start_recording', { planId: 'a'.repeat(32) + '\n' }]
  ];
  const [tools, ...results] = roundTrip('--mcp-control', [rpc(0, 'tools/list', modern),
    ...invalid.map(([name,args], i) => rpc(i + 1, 'tools/call', { ...modern, name, arguments: args }))]);
  const list = tools.result.tools;
  const extra = list.slice(5);
  assert.deepEqual(extra.map(t => t.name).sort(), ['cancel_recording','check_recorder','control_transcription','course_report','desk_status','open_course',
    'open_recorder','open_workbench','pause_recording','prepare_recording','rebuild_notes','resume_recording',
    'scan_courses','start_recording','stop_recording','transcribe_course','wait_for_action','wait_for_recording','wait_for_transcription']);
  assert.deepEqual(list.find(t=>t.name==='transcribe_course').inputSchema.properties.scope.enum,['missing','all']);
  assert.equal(list.find(t=>t.name==='transcribe_course').inputSchema.properties.lessonIds.maxItems,120);
  assert.deepEqual(list.find(t=>t.name==='control_transcription').inputSchema.required,['jobId','operation']);
  assert.deepEqual(list.find(t=>t.name==='prepare_recording').inputSchema.properties.mode.enum,['study','wechat','audio','local','hybrid']);
  for (const tool of list) {
    assert.equal(tool.inputSchema.additionalProperties, false);
    if (tool.name === 'start_recording' || tool.name === 'stop_recording') {
      assert.equal(tool.annotations.readOnlyHint, false);
      assert.equal(tool.annotations.idempotentHint, true);
    }
  }
  for (const {result} of results) assert.equal(result.isError, true);
  const readonly = exchange(...extra.map(t => rpc(t.name, 'tools/call', { name: t.name, arguments: {} })));
  assert.ok(readonly.every(r => r.result.isError));
});

test('malformed requests, unknown tools, file paths and commands are rejected', () => {
  const calls = [
    ['mcp_status', { path: 'x' }], ['list_courses', { limit: 0 }], ['list_courses', { limit: 121 }],
    ['list_courses', { offset: -1 }], ['list_courses', { platform: 'vimeo' }],
    ['list_courses', { completed: 'true' }], ['list_courses', { query: '  ' }],
    ['list_exports', { course: 'test', query: 'test' }],
    ['recording_status', { taskId: 'x' }], ['queue_progress', { taskId: 'a'.repeat(32), limit: 1 }],
    ['list_exports', {}], ['list_exports', { course: '../secret' }], ['list_exports', { course: 'CON' }],
    ['list_exports', { course: 'D:\\User' }], ['list_courses', { course: 5 }], ['list_courses', ['x']],
    ['list_courses', { url: 'https://not-allowed.invalid' }], ['recording_status', { course: 'test' }],
    ['queue_progress', { stop: true }], ['start', {}], ['navigate', {}], ['read_file', {}]
  ].map(([name, args], id) => rpc(id, 'tools/call', { ...modern, name, arguments: args }));
  const frames = exchange(...calls, '{', rpc(50, 'files/read'),
    rpc(51, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } }),
    rpc(52, 'ping'));
  assert.equal(frames.length, calls.length + 4);
  for (const frame of frames.slice(0, calls.length)) {
    assert.equal(frame.result.isError, true);
    assert.equal(frame.result.resultType, 'complete');
    assert.doesNotMatch(JSON.stringify(frame.result), /secret|D:|https:|\\\\/);
  }
  assert.equal(frames.at(-4).error.code, -32700);
  assert.equal(frames.at(-3).error.code, -32601);
  assert.equal(frames.at(-2).error.code, -32022);
  assert.deepEqual(frames.at(-1).result, {});
});

// This process has its own Console, Browser, vault, mock recorder and random
// pipe suffix. It cannot direct any test operation to a real CourseDesk.
test('live stdio → workbench → queue → saved note, double submit, stale stop and automatic next lesson',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1', timeout: 115000 }, async () => {
    const child = spawn(exe, ['--self-test-control'], { windowsHide: true, stdio: ['pipe','pipe','inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exit = once(child, 'exit');
    let index = 0;
    async function send(method, params) {
      const id = ++index;
      child.stdin.write(JSON.stringify(rpc(id, method, params)) + '\n');
      const response = await lines.next();
      assert.equal(response.done, false, 'test workbench ended early');
      const frame = JSON.parse(response.value);
      assert.equal(frame.id, id);
      assert.ok(!frame.error, JSON.stringify(frame.error));
      return frame.result;
    }
    async function tool(name, args = {}, error = false) {
      const r = await send('tools/call', { name, arguments: args });
      assert.equal(!!r.isError, error, name + ' ' + JSON.stringify(r.content).slice(0, 280));
      assert.doesNotMatch(JSON.stringify(r), /https?:|[A-Z]:\\\\|离线模拟摘要/);
      return r.structuredContent;
    }
    async function until(check, ms = 30000) {
      const deadline = Date.now() + ms;
      for (;;) {
        const state = await tool('desk_status');
        if (check(state)) return state;
        if (Date.now() > deadline || state.lastResult?.outcome === 'failed')
          assert.fail('control timed out ' + JSON.stringify(state) + ' ' + JSON.stringify(await tool('recording_status')));
        await wait(250);
      }
    }
    try {
      await send('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'tests', version: '1' } });
      child.stdin.write(JSON.stringify(rpc(undefined, 'notifications/initialized')) + '\n');
      const state = await tool('open_workbench');
      assert.equal(state.enabled, true);
      assert.equal(state.recorderActive, false);
      assert.equal(state.wechatInput, 'idle');
      assert.equal(state.deviceRecoveryPending, false);
      assert.equal(state.pendingNotes, 0);
      assert.equal(state.version, version);
      assert.equal(state.lessonCount, 3);
      assert.equal((await tool('mcp_status')).mode, 'control');
      assert.equal((await tool('check_recorder')).simulated, true);
      const recorder = await tool('open_recorder');
      assert.equal(recorder.windowState, 'ready');
      assert.equal(recorder.ready, true);
      assert.equal((await tool('desk_status')).recorderActive, false);
      const { courses } = await tool('list_courses', { course: '联调课程' });
      assert.equal(courses.length, 3);
      const ids = courses.map(c => c.lessonId);
      const filter = { query: '联调', platform: 'tongji', completed: false, limit: 1 };
      const page = await tool('list_courses', filter);
      assert.equal(page.total, 2);
      assert.equal(page.count, 1);
      assert.equal(page.courses[0].lessonId, ids[1]);
      const second = await tool('list_courses', { ...filter, offset: page.nextOffset });
      assert.equal(second.courses[0].lessonId, ids[2]);
      assert.equal(second.nextOffset, null);
      assert.equal((await tool('list_courses', { platform: 'bilibili' })).total, 0);
      assert.equal((await tool('list_courses', { query: '10-02' })).courses[0].lessonId, ids[1]);
      await tool('prepare_recording', { source: 'selection' }, true);
      await tool('prepare_recording', { source: 'current' }, true);
      const back = await tool('prepare_recording', { source: 'resume', rewindTo: 5, splitMinutes: 45 });
      assert.equal(back.lessons[0].from, 2);
      assert.equal(back.splitMinutes, 45);
      await tool('prepare_recording', { source: 'resume', rewindTo: 10 }, true);
      const resume = await tool('prepare_recording', { source: 'resume' });
      assert.equal(resume.lessons[0].from, 6.25);
      assert.equal(resume.count, 2);
      assert.deepEqual(resume.lessons.map(l => l.lessonId), ids.slice(1));
      const picked = await tool('prepare_recording', { source: 'lessons', lessonIds: ids.slice(1).reverse() });
      assert.deepEqual(picked.lessons.map(l => l.lessonId), ids.slice(1).reverse());
      await tool('start_recording', { planId: resume.planId }, true);
      const plan = await tool('prepare_recording', { source: 'course', course: '联调课程' });
      assert.equal(plan.skippedCompleted, 1);
      assert.equal((await tool('list_exports', { course: '联调课程' })).files.length, 0);
      const start = await tool('start_recording', { planId: plan.planId });
      const retry = await tool('start_recording', { planId: plan.planId });
      assert.equal(retry.taskId, start.taskId);
      assert.equal(retry.duplicate, true);
      const started = await tool('wait_for_recording', { taskId: start.taskId, until: 'started', timeoutSeconds: 12 });
      assert.ok(started.reached && started.recordingConfirmed && !started.timedOut && !started.ended);
      assert.equal(started.task.lessonId, ids[1]);
      assert.equal(started.task.total, 2);
      assert.equal(started.task.index, 1);
      const expired = await tool('wait_for_recording', { taskId: start.taskId, until: 'ended', timeoutSeconds: 1 });
      assert.ok(expired.timedOut && !expired.reached && !expired.ended);
      await tool('wait_for_recording', { taskId: 'e'.repeat(32), until: 'ended' }, true);
      await tool('queue_progress', { taskId: 'e'.repeat(32) }, true);
      await tool('recording_status', { taskId: 'e'.repeat(32) }, true);
      const active = await until(s => s.recorderActive && s.task?.stage === 'playing' && s.task.position >= 7);
      assert.equal(active.wechatInput, 'cable');
      assert.equal(active.task.taskId, start.taskId);
      assert.equal(active.devicesInUse, true);
      const current = await tool('recording_status', { taskId: start.taskId });
      assert.equal(current.task.taskId, start.taskId);
      assert.equal(current.task.lesson.lessonId, ids[1]);
      assert.equal(current.latestAudio, null);
      await tool('stop_recording', { taskId: 'e'.repeat(32) }, true);
      await tool('prepare_recording', { source: 'resume' }, true);
      await tool('scan_courses', {}, true);
      await tool('check_recorder', {}, true);
      await tool('open_recorder', {}, true);
      // A waiter on this very same stdio stream must not delay a stop.
      const waiting = rpc(++index, 'tools/call', { ...modern, name: 'wait_for_recording',
        arguments: { taskId: start.taskId, until: 'ended', timeoutSeconds: 12 } });
      child.stdin.write(JSON.stringify(waiting) + '\n');
      await wait(150);
      const firstStop = await tool('stop_recording', { taskId: start.taskId });
      assert.equal(firstStop.stopping, true);
      const completed = JSON.parse((await lines.next()).value);
      assert.equal(completed.id, waiting.id);
      assert.equal(completed.result.resultType, 'complete');
      assert.equal(completed.result.structuredContent.result.outcome, 'stopped');
      assert.equal(completed.result.structuredContent.result.savedCount, 1);
      assert.equal(completed.result.structuredContent.needsAttention, false);
      assert.equal((await tool('stop_recording', { taskId: start.taskId })).duplicate, true);
      const stopped = await until(s => !s.busy && s.lastResult?.outcome === 'stopped');
      assert.equal(stopped.devicesInUse, false);
      assert.equal(stopped.recorderActive, false);
      assert.equal(stopped.wechatInput, 'idle');
      assert.equal(stopped.deviceRecoveryPending, false);
      const saved = await tool('recording_status');
      assert.equal(saved.state, 'stopped');
      assert.equal(saved.task.taskId, start.taskId);
      assert.equal(saved.task.savedCount, 1);
      assert.match(saved.task.lastExport.note, /^微信草稿\/.+\.md$/);
      assert.equal(saved.task.lastExport.lessonId, ids[1]);
      assert.equal(saved.task.lastExport.audio, null);
      assert.ok(saved.task.savedTo >= 7);
      const after = await tool('prepare_recording', { source: 'resume' });
      assert.ok(Math.abs(after.lessons[0].from - saved.task.savedTo + 3) < .002);
      const next = await tool('start_recording', { planId: after.planId });
      assert.notEqual(start.taskId, next.taskId);
      await tool('stop_recording', { taskId: start.taskId });
      assert.equal((await tool('desk_status')).task.taskId, next.taskId);
      await until(s => s.lastResult?.outcome === 'complete' && !s.busy, 47000);
      const result = await tool('queue_progress', { taskId: next.taskId });
      assert.equal(result.state, 'complete');
      assert.equal(result.task.savedCount, 2);
      assert.deepEqual(result.queue.map(r => r.state), ['finished','finished']);
      assert.deepEqual(result.queue.map(r => r.lesson.lessonId), ids.slice(1));
      assert.deepEqual(result.receipts.map(r => r.lessonId), ids.slice(1));
      assert.ok(result.receipts.every(r => r.note.endsWith('.md') && !r.audio && !r.deferred));
      assert.notEqual(result.receipts[0].note, saved.task.lastExport.note);
      assert.equal(result.task.savedCount, 2);
      assert.equal((await tool('list_exports', { course: '联调课程' })).files.length, 3);
      const exported = await tool('list_exports', { course: '联调课程', limit: 2 });
      assert.equal(exported.total, 3);
      assert.equal(exported.nextOffset, 2);
      const end = await tool('list_exports', { course: '联调课程', limit: 2, offset: exported.nextOffset });
      assert.equal(end.nextOffset, null);
      assert.equal(new Set([...exported.files, ...end.files].map(f => f.file)).size, 3);
      await tool('prepare_recording', { source: 'resume' }, true);
      const audio = await tool('prepare_recording', { source: 'lessons', lessonIds: ids.slice(1), mode: 'audio' });
      assert.equal(audio.mode, 'audio');
      assert.equal(audio.switchesDevices, false);
      assert.equal(audio.writesWave, true);
      assert.equal(audio.saveNotes, false);
      assert.deepEqual(audio.lessons.map(row => row.from), [0,0]);
      const repair = await tool('prepare_recording', { source: 'lessons', lessonIds: ids.slice(1), mode: 'audio', fromStart: false });
      assert.equal(repair.repairAudio, true);
      assert.deepEqual(repair.lessons.map(l => l.gaps), [[{ from:0, to:22 }], [{ from:0, to:2 }]]);
      const capture = await tool('start_recording', { planId: repair.planId });
      const live = await tool('wait_for_recording', { taskId: capture.taskId });
      assert.equal(live.recordingConfirmed, true);
      assert.equal(live.devicesInUse, false);
      assert.equal(live.task.kind, 'audio');
      assert.ok(live.task.remainingSeconds > 0 && live.task.remainingSeconds <= 22);
      await until(s => !s.busy && s.lastResult?.taskId === capture.taskId && s.lastResult?.savedCount === 2);
      const split = await tool('recording_status');
      assert.equal(split.parallel.taskId, capture.taskId);
      assert.deepEqual(split.parallel.rows.map(r => r.stage), ['saved','saved']);
      assert.deepEqual(split.parallel.rows.map(r => r.lessonId), ids.slice(1));
      assert.ok(split.parallel.rows.every(r => r.file.endsWith('.wav')));
      assert.equal(split.task.taskId, next.taskId);
      assert.equal(split.latestAudio, null);
      const scoped = await tool('recording_status', { taskId: capture.taskId });
      assert.equal(scoped.task, null);
      assert.equal(scoped.state, 'ended');
      assert.equal(scoped.parallel.taskId, capture.taskId);
      assert.equal((await tool('recording_status', { taskId: next.taskId })).parallel, null);
      const wav = (await tool('list_exports', { course: '联调课程' })).files.filter(f => f.file.endsWith('.wav'));
      assert.equal(wav.length, 2);
      assert.ok(wav.every(f => f.sizeMatchesHeader));
      assert.ok(wav.some(f => Math.abs(f.seconds - 22) < 1));
      assert.ok(wav.some(f => Math.abs(f.seconds - 2) < 1));
      assert.ok(split.parallel.rows.every(r => r.savedParts === 1 && r.part === 1 && r.from === 0));
      const afterCapture = await tool('course_report', { course: '联调课程' });
      assert.equal(afterCapture.recorded, 2);
      assert.equal(afterCapture.unassignedAudio, 0);
      assert.equal(afterCapture.localPending, 2);
      assert.equal(afterCapture.localTranscripts, 0);
      assert.equal(afterCapture.wechatTranscripts, 0);
      assert.equal((await tool('desk_status')).localModelInstalled, false);
      await tool('wait_for_transcription', {jobId:'a'.repeat(32),timeoutSeconds:1}, true);
      await tool('control_transcription', {jobId:'a'.repeat(32),operation:'pause'}, true);
      await tool('transcribe_course', {course:'联调课程',scope:'missing'}, true);
      await tool('prepare_recording', {source:'course',course:'联调课程',mode:'local'}, true);
      const unchanged=await tool('desk_status');
      assert.equal(unchanged.busy,false);
      assert.equal(unchanged.transcription,null);
      await tool('prepare_recording', { source: 'lessons', lessonIds: ids.slice(1), mode: 'audio', fromStart: false }, true);
      const one = await tool('prepare_recording', { source: 'lessons', lessonIds: [ids[1]], mode: 'audio' });
      const single = await tool('start_recording', { planId: one.planId });
      await until(s => s.task?.taskId === single.taskId && s.task.stage === 'playing');
      await wait(1350);
      await tool('stop_recording', { taskId: single.taskId });
      await until(s => !s.busy && s.lastResult?.taskId === single.taskId && s.lastResult.outcome === 'stopped');
      const partial = (await tool('list_exports', { course: '联调课程' })).files.filter(f => f.file.includes('未完成'));
      assert.equal(partial.length, 1);
      assert.ok(partial[0].seconds > 0);
      const partialJob = await tool('recording_status', { taskId: single.taskId });
      assert.equal(partialJob.parallel.rows[0].file, partial[0].file);
      const opening = await tool('open_course', { lessonId: ids[2] });
      const opened = await tool('wait_for_action', { actionId: opening.actionId });
      assert.equal(opened.action.state, 'complete');
      assert.equal(opened.canScan, true);
      assert.equal(opened.currentIdentified, true);
      const here = await tool('prepare_recording', { source: 'current', saveNotes: true, fromStart: true });
      assert.equal(here.lessons[0].lessonId, ids[2]);
      assert.equal(here.lessons[0].from, 0);
      const scan = await tool('scan_courses');
      await tool('wait_for_action', { actionId: opening.actionId }, true);
      const scanned = await tool('wait_for_action', { actionId: scan.actionId });
      assert.equal(scanned.action.state, 'complete');
      assert.ok(scanned.action.recognized > 0);
    } finally {
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0);
    }
  });

test('整课原音的真实 MCP 队列在两个播放器上跑完三讲，不需要客户端逐讲启动',
  { skip: process.env.COURSEDESK_CONTROL_TEST !== '1', timeout: 95000 }, async () => {
    const child = spawn(exe, ['--self-test-control'], { windowsHide: true, stdio: ['pipe','pipe','inherit'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exit = once(child, 'exit');
    let id = 0;
    const tool = async (name, args = {}, fail = false) => {
      child.stdin.write(JSON.stringify(rpc(++id, 'tools/call', { ...modern, name, arguments: args })) + '\n');
      const frame = JSON.parse((await lines.next()).value);
      assert.equal(frame.id, id);
      assert.equal(!!frame.result?.isError, fail, name + ' ' + JSON.stringify(frame).slice(0,400));
      return frame.result.structuredContent;
    };
    try {
      assert.equal((await tool('open_workbench')).lessonCount, 3);
      const course = '联调课程';
      const p = { source:'course', mode:'audio', course, fromStart:false };
      const { courses } = await tool('list_courses', { course });
      const action = await tool('open_course', { lessonId:courses[0].lessonId });
      assert.equal((await tool('wait_for_action', { actionId:action.actionId })).action.state,'complete');
      // Produce a real, nonzero resume point with the isolated fake recorder.
      // The subsequent audio-only queue opens a new muted WebView for it.
      const seed = await tool('prepare_recording', { source:'lessons', mode:'study', lessonIds:[courses[1].lessonId] });
      const first = await tool('start_recording', { planId:seed.planId });
      const live = await tool('wait_for_recording', { taskId:first.taskId, until:'started' });
      assert.equal(live.recordingConfirmed, true);
      await wait(5800);
      await tool('stop_recording', { taskId:first.taskId });
      await tool('wait_for_recording', { taskId:first.taskId, until:'ended', timeoutSeconds:18 });
      const partial = await tool('course_report', { course });
      const missing = partial.lessons[1].gaps[0].from;
      assert.ok(missing > 3 && missing < 18, JSON.stringify(partial.lessons[1]));
      await tool('prepare_recording', { source:'course', mode:'audio', course }, true);
      const plan = await tool('prepare_recording', p);
      assert.equal(plan.count,3);
      assert.ok(Math.abs(plan.lessons[1].from - (missing - 3)) < .002);
      assert.equal(plan.maxParallel,2);
      assert.equal(plan.switchesDevices,false);
      const { taskId } = await tool('start_recording',{ planId:plan.planId });
      const finished = await tool('wait_for_recording',{ taskId, until:'ended', timeoutSeconds:30 });
      const result = await tool('recording_status',{ taskId });
      assert.equal(finished.state,'complete',JSON.stringify(result.parallel));
      assert.equal(finished.wechatInput,'idle');
      assert.ok(!finished.devicesInUse && !finished.deviceRecoveryPending);
      assert.equal(result.parallel.rows.length,3);
      assert.deepEqual(result.parallel.rows.map(r => r.lessonId), plan.lessons.map(l => l.lessonId));
      assert.ok(Math.abs(result.parallel.rows[1].from - (missing - 3)) < .15);
      assert.ok(result.parallel.rows.every(r => r.stage === 'saved' && r.savedParts === 1 && r.file.endsWith('.wav')));
      assert.ok(result.parallel.rows.every(r => r.issue === null && r.retries === 0));
      const status = await tool('course_report',{ course });
      assert.equal(status.recorded,3);
      assert.equal(status.lessons[1].verifiedParts,2);
      assert.equal(status.lessons[1].transcript,false);
      assert.equal(status.missingRanges,0);
      await tool('prepare_recording',p,true);
    } finally {
      child.stdin.end();
      assert.equal((await exit)[0],0);
    }
  });

function fixture(study) {
  const rows = [1, 2, 3].map(i => ({ url: 'https://look.tongji.edu.cn/livingroom?course_id=33&sub_id=' + i + '&tenant_code=222',
    group: '课程', title: '第' + i + '讲', seconds: [50,35,0][i-1], duration: 50, done: i === 1 }));
  const saved = { urls: rows.map(row => row.url), index: 1, stage: 'finishing', stamp: 1000,
    outcome: 'failed', seconds: 35, save: true, savedTo: 21, startedAt: 21 };
  const state = { courses: new Map(rows.map(row => [row.url, row])), groups: new Map([['33', rows]]),
    history: JSON.stringify(saved), folder: 'PRIVATE', minutes: 30, archive: true, enabled: true };
  const events = [];
  let now = 17000;
  const handle = makeDeskControl({
    study,
    state: () => state,
    start(plan, id) {
      events.push(['start',id]);
      state.task = { taskId: id, record: true, signal: { aborted: false }, canSave: true };
    },
    stop(task) { events.push(['stop',task.taskId]); task.graceful = true; }
  }, () => now);
  return { command: (name, args, age = 1) => handle(name, args, now + age), state, rows, saved, events, tick: n => now += n };
}

test('补录预览跳过已完成的课次，重新核对文件变化，禁止自填片段或覆盖有效录音', async () => {
  let cursor = 25, reject = false;
  const { rows, command, events } = fixture({ async remap(items, options) {
    assert.equal(options.requireVerified, true);
    if (reject) throw new Error('已有音频暂未能归入课次');
    return { items: [items[1]], ids: [await lessonId(items[1].url)],
      ranges: [[{ from: cursor, to: 50 }]], durations: [50], skipped: 1 };
  } });
  const lessonIds = await Promise.all(rows.slice(0, 2).map(r => lessonId(r.url)));
  const args = { source: 'lessons', lessonIds, mode: 'audio', fromStart: false };
  const { value: p } = await command('prepare_recording', args);
  assert.equal(p.count, 1);
  assert.equal(p.skippedCompleted, 1);
  assert.equal(p.lessons[0].lessonId, lessonIds[1]);
  assert.equal(p.lessons[0].from, 22);
  assert.deepEqual(p.lessons[0].gaps, [{ from: 25, to: 50 }]);
  assert.ok(p.quiet && p.repairAudio && p.writesWave && !p.switchesDevices && !p.saveNotes);
  cursor = 30;
  assert.match((await command('start_recording', { planId: p.planId })).error, /变化/);
  reject = true;
  assert.match((await command('prepare_recording', args)).error, /核对/);
  assert.deepEqual(events, []);
});

test('整课原音按 WAV 缺口排队，播放进度不能跳过缺原音的课次，未经校验不允许批量重录', async () => {
  const { command, events, rows } = fixture({ async remap(items, options) {
    assert.ok(options.requireVerified);
    assert.equal(items.length, 3);
    return { items, ids: await Promise.all(items.map(i => lessonId(i.url))),
      ranges: items.map(() => [{ from: 19, to: 50 }]), durations: items.map(() => 50), skipped: 0 };
  } });
  const byName = { source: 'course', course: '课程', mode: 'audio' };
  const byId = { source: 'lessons', lessonIds: await Promise.all(rows.map(i => lessonId(i.url))), mode: 'audio' };
  for (const args of [byName, byId]) {
    assert.ok((await command('prepare_recording', args)).error);
    const reply = await command('prepare_recording', { ...args, fromStart: false });
    assert.equal(reply.value.count, 3);
    assert.equal(reply.value.maxParallel, 2);
    assert.equal(reply.value.openRetries, 2);
    assert.ok(reply.value.lessons.every(r => r.from === 16));
    assert.ok(reply.value.quiet && !reply.value.switchesDevices && reply.value.writesWave);
  }
  assert.deepEqual(events, []);
  const { value } = await command('prepare_recording', { ...byName, fromStart: false });
  assert.equal((await command('start_recording', { planId: value.planId })).value.count, 3);
  assert.equal(events.length, 1);
});

test('resume restores only remaining lessons and protects an unconfirmed segment, even when its start is zero', async () => {
  const { command, state, saved, events } = fixture();
  const { value } = await command('prepare_recording', { source: 'resume' });
  assert.equal(value.recoveringUnsavedPart, true);
  assert.equal(value.lessons[0].from, 18);
  assert.equal(value.saveNotes && value.backupAudio && value.quiet, true);
  assert.equal(value.count, 2);
  assert.doesNotMatch(JSON.stringify(value), /https|PRIVATE/);
  state.history = JSON.stringify({ ...saved, startedAt: 0, savedTo: 0 });
  const beginning = await command('prepare_recording', { source: 'resume' });
  assert.equal(beginning.value.lessons[0].from, 0);
  assert.equal(events.length, 0);
});

test('stale, changed, superseded or disabled requests cannot start, stop or modify a queue', async () => {
  for (const alter of [
    f => { f.tick(300001); }, f => { f.state.archive = false; }, f => { f.state.folder = 'CHANGED'; },
    f => { f.state.enabled = false; }, f => { f.rows[1].seconds = 44; }, f => { f.state.scanning = true; },
    f => { f.state.loading = true; }, f => { f.state.blocked = true; }, f => { f.state.minutes = 45; },
    f => { f.state.courses.delete(f.rows[2].url); }, f => f.command('prepare_recording', { source: 'course', course: '课程' })
  ]) {
    const f = fixture();
    const ready = await f.command('prepare_recording', { source: 'resume' });
    await alter(f);
    assert.ok((await f.command('start_recording', { planId: ready.value.planId })).error);
    assert.deepEqual(f.events, []);
  }
  const f = fixture();
  f.state.enabled = false;
  assert.deepEqual((await f.command('desk_status', {})).value, { connected: true, enabled: false });
  assert.ok((await f.command('open_course', { platform: 'tongji' })).error);
});

test('ambiguous course, absent vault and missing lessons are rejected, single-session defaults stay local', async () => {
  const { command, state, rows } = fixture();
  state.groups.set('other', [rows[1]]);
  assert.match((await command('prepare_recording', { source: 'course', course: '课程' })).error, /同名/);
  const args = { source: 'lessons', lessonIds: [await lessonId(rows[0].url)] };
  state.folder = '';
  const result = await command('prepare_recording', args);
  assert.equal(result.value.saveNotes, false);
  assert.equal(result.value.backupAudio, false);
  assert.equal(result.value.lessons[0].replay, true);
  assert.equal(result.value.lessons[0].from, 0);
  assert.equal((await command('prepare_recording', { ...args, backupAudio: true })).value, undefined);
  assert.ok((await command('prepare_recording', { source: 'resume' })).error);
  state.folder = 'PRIVATE';
  assert.ok((await command('prepare_recording', { source: 'resume', saveNotes: false })).error);
  state.courses.delete(rows[2].url);
  assert.match((await command('prepare_recording', { source: 'resume' })).error, /不完整/);
});

test('fresh task IDs, expired command deadlines and repeated stops never cause a forced cancellation', async () => {
  const f = fixture();
  const { value } = await f.command('prepare_recording', { source: 'resume' });
  assert.ok((await f.command('start_recording', value, -100)).error);
  const started = await f.command('start_recording', value);
  assert.equal((await f.command('start_recording', value)).value.duplicate, true);
  const args = { taskId: started.value.taskId };
  assert.ok((await f.command('stop_recording', { taskId: 'c'.repeat(32) })).error);
  await f.command('stop_recording', args);
  f.tick(9000);
  assert.equal((await f.command('stop_recording', args)).value.duplicate, true);
  assert.deepEqual(f.events, [['start', args.taskId], ['stop', args.taskId]]);
});
