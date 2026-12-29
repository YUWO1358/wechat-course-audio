// Opt-in client compatibility test. Only a temporary CODEX_HOME is used.
// The client does not send prompts to a model or connect to a live recorder.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { clientConfig } from './ui/mcp-setup.js';

const version = (await readFile(new URL('CourseDesk.csproj', import.meta.url), 'utf8')).match(/<Version>([^<]+)/)[1];
const exe = process.env.COURSEDESK_TEST_EXE || fileURLToPath(new URL('bin/v' + version + '/CourseDesk.exe', import.meta.url));
const enabled = process.env.COURSEDESK_CODEX_TEST === '1';
const example = "D:\\录课 文件\\Demo's [预览] $test & (新)\\CourseDesk.exe";

test('generated client settings preserve Windows paths and separate the control flag', () => {
  for (const control of [false, true]) {
    const arg = control ? '--mcp-control' : '--mcp';
    const json = JSON.parse(clientConfig(example, control, 'json'));
    assert.deepEqual(json.mcpServers.course_desk, { command: example, args: [arg] });
    const old = JSON.parse(clientConfig(example,control,'vscode'));
    assert.deepEqual(old,{servers:{course_desk:{type:'stdio',command:example,args:[arg]}}});
    const copilot = JSON.parse(clientConfig(example,control,'copilot'));
    assert.deepEqual(copilot,{mcpServers:{course_desk:{type:'stdio',command:example,args:[arg],
      tools:control?['*']:['mcp_status','list_courses','recording_status','queue_progress','list_exports']}}});
    assert.equal(clientConfig(example, control, 'powershell'),
      "codex mcp add course_desk -- '" + example.replaceAll("'", "''") + "' " + arg);
    assert.equal(clientConfig(example, control, 'manual'), example);
    const [section, command, args] = clientConfig(example, control, 'toml').split('\n');
    assert.equal(section, '[mcp_servers.course_desk]');
    assert.equal(JSON.parse(command.slice('command = '.length)), example);
    assert.deepEqual(JSON.parse(args.slice('args = '.length)), [arg]);
  }
});

async function isolated(t) {
  const parent = fileURLToPath(new URL('../tests/.run/', import.meta.url));
  await mkdir(parent, { recursive: true });
  const base = await realpath(parent);
  const cwd = await mkdtemp(join(base, 'codex-mcp-'));
  t.after(async () => {
    assert.equal(dirname(await realpath(cwd)), base);
    await rm(cwd, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 });
  });
  const env = { ...process.env, CODEX_HOME: cwd };
  delete env.OPENAI_API_KEY;
  delete env.CODEX_API_KEY;
  return { env, cwd, windowsHide: true };
}

test('Codex reads both settings formats, including paths with spaces and quotes', { skip: !enabled }, async t => {
  const options = await isolated(t);
  const run = (command, args) => {
    const child = spawnSync(command, args, { ...options, encoding: 'utf8', timeout: 15000 });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    return child.stdout;
  };
  for (const control of [false, true]) {
    run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', clientConfig(example, control, 'powershell')]);
    const get = () => JSON.parse(run('codex', ['mcp', 'get', 'course_desk', '--json'])).transport;
    const fromCli = get();
    assert.equal(fromCli.command, example);
    assert.deepEqual(fromCli.args, [control ? '--mcp-control' : '--mcp']);
    await writeFile(join(options.cwd, 'config.toml'), clientConfig(example, control, 'toml'));
    assert.deepEqual(get(), fromCli);
  }
});

// Exercise the shipped Codex client, including its MCP discovery decoder.
// No turn/start: this is only a local, ephemeral tool connection.
async function codex(t, simulated, check) {
  const options = await isolated(t);
  const config = clientConfig(exe, true, 'toml');
  await writeFile(join(options.cwd, 'config.toml'), simulated ? config.replace('"--mcp-control"', '"--self-test-control"') : config);
  const child = spawn('codex', ['app-server', '--stdio'], { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  const exit = once(child, 'exit');
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let seq = 0, problem = '';
  child.stderr.on('data', data => {
    if (data.toString().includes('MCP server startup failed')) problem = data.toString().slice(0, 500);
  });
  async function rpc(method, params) {
    const id = ++seq;
    child.stdin.write(JSON.stringify({ method, id, params }) + '\n');
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done, problem || 'Unexpected Codex exit');
      const msg = JSON.parse(line.value);
      if (msg.id !== id || msg.method) continue;
      assert.ok(!msg.error, problem || JSON.stringify(msg.error));
      return msg.result;
    }
  }
  const timeout = setTimeout(() => child.kill(), 90000);
  try {
    await rpc('initialize', { clientInfo: { name: 'course_desk_test', version: '1' }, capabilities: { experimentalApi: true } });
    child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n');
    const { thread } = await rpc('thread/start', { ephemeral: true, cwd: options.cwd, sandbox: 'read-only' });
    const threadId = thread.id;
    const catalog = await rpc('mcpServerStatus/list', { threadId, serverName: 'course_desk' });
    const server = catalog.data.find(entry => entry.name === 'course_desk');
    assert.equal(server?.serverInfo?.version, version, problem);
    assert.ok(server.tools.wait_for_recording && server.tools.mcp_status);
    const tool = async (name, args = {}) => {
      const reply = await rpc('mcpServer/tool/call', { threadId, server: 'course_desk', tool: name, arguments: args });
      assert.equal(reply.isError, false, JSON.stringify(reply.content).slice(0, 250));
      assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
      return reply.structuredContent;
    };
    const status = await tool('mcp_status');
    assert.equal(status.mode, 'control');
    assert.equal(status.toolCount, Object.keys(server.tools).length);
    await check(tool);
  } finally {
    child.stdin.end();
    const [code] = await exit;
    clearTimeout(timeout);
    assert.equal(code, 0, problem);
  }
}

test('real Codex client discovers the control catalog and calls the non-recording diagnostic',
  { skip: !enabled, timeout: 105000 }, t => codex(t, false, async tool => {
    // Only on the explicit post-install check. Never start the workbench,
    // play a course or request any note contents.
    if (process.env.COURSEDESK_VERIFY_INSTALL !== '1') return;
    const state = await tool('desk_status');
    assert.equal(state.connected,true);
    assert.equal(state.enabled,true);
    assert.equal(state.version,version);
    const library = await tool('list_courses',{limit:1});
    assert.equal(library.total,state.lessonCount);
    assert.ok(library.courses.length<=1);
    const course = process.env.COURSEDESK_VERIFY_COURSE;
    if (course) {
      const report = await tool('course_report',{course});
      assert.ok(report.total>0 && report.lessons.length===report.total);
      assert.equal(report.course,course);
      assert.equal(report.issues.length,0);
      console.log('Verified course report', {total:report.total,recorded:report.recorded,missing:report.missingRanges});
    }
  }));

test('real Codex client controls a private simulated workbench and verifies the saved note',
  { skip: !enabled, timeout: 105000 }, t => codex(t, true, async tool => {
    // Ensure this client always targets the simulated entry point before
    // submitting any commands with effects.
    const diagnostic = await tool('check_recorder');
    assert.ok(diagnostic.simulated && diagnostic.ready);
    const library = await tool('list_courses', { query: '联调课程', completed: false });
    assert.equal(library.total, 2);
    const plan = await tool('prepare_recording', {
      source: 'lessons', lessonIds: [library.courses[0].lessonId], saveNotes: true, splitMinutes: 45, fromStart: true
    });
    assert.equal(plan.lessons[0].from, 0);
    const { taskId } = await tool('start_recording', { planId: plan.planId });
    const active = await tool('wait_for_recording', { taskId, until: 'started' });
    assert.equal(active.task.splitMinutes, 45);
    assert.equal(active.recordingConfirmed, true);
    await delay(1200);
    await tool('stop_recording', { taskId });
    const stop = await tool('wait_for_recording', { taskId, until: 'ended' });
    assert.equal(stop.state, 'stopped');
    assert.equal(stop.result.savedCount, 1);
    const queue = await tool('queue_progress', { taskId });
    const files = await tool('list_exports', { course: '联调课程' });
    assert.match(queue.receipts[0].note, /\.md$/);
    assert.equal(queue.receipts[0].note, files.files[0].file);
    assert.doesNotMatch(JSON.stringify(queue), /https?:|[A-Z]:\\|离线模拟摘要/);
  }));
