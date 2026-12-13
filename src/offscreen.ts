import { normalizeVolume, validDeviceId } from './protocol.js';
import type { RouteSettings, RouteState } from './protocol.js';

export type AudioCommand =
  | { type: 'status' | 'pause' | 'stop' }
  | { type: 'resume'; courseUrl?: string }
  | { type: 'volume'; volume: number }
  | { type: 'start'; streamId: string; tabId: number; title: string; settings: RouteSettings; courseUrl?: string };

interface Output {
  player: HTMLAudioElement;
  destination: MediaStreamAudioDestinationNode;
  deviceId: string;
  name: string;
  gain: GainNode;
}

interface Meter {
  node: AnalyserNode;
  data: Float32Array<ArrayBuffer>;
}

interface ActiveRoute {
  courseUrl?: string;
  stream: MediaStream;
  context: AudioContext;
  tabId: number;
  title: string;
  output: { monitor: Output; cable: Output };
  inputMeter: Meter;
  cableMeter: Meter;
  monitorVolume: number;
  paused: boolean;
  listeners: AbortController;
}

let active: ActiveRoute | null = null;
let terminal: RouteState = { status: 'stopped' };

function deadline<T>(operation: Promise<T>, ms: number, message: string): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([operation, limit]).finally(() => clearTimeout(timeout));
}

function stopTracks(stream: MediaStream | undefined): void {
  stream?.getTracks().forEach((track) => track.stop());
}

async function release(stream: MediaStream | undefined, context: AudioContext | undefined, outputs: Output[]): Promise<void> {
  stopTracks(stream);
  for (const output of outputs) {
    output.player.pause();
    output.player.srcObject = null;
    output.player.remove();
    stopTracks(output.destination.stream);
  }
  if (context && context.state !== 'closed') {
    await deadline(context.close(), 2000, '音频设备关闭超时。').catch(() => undefined);
  }
}

function createOutput(context: AudioContext, deviceId: string, name: string): Output {
  const destination = context.createMediaStreamDestination();
  const gain = context.createGain();
  gain.gain.value = 0;
  const player = document.createElement('audio');
  document.body.append(player);
  return { player, destination, deviceId, name, gain };
}

async function selectOutput(output: Output): Promise<void> {
  try {
    await deadline(output.player.setSinkId(output.deviceId), 5000, '打开设备超时。');
  } catch (error) {
    const detail = error instanceof DOMException && error.name === 'NotFoundError'
      ? '设备已断开或已更换，请在设置中重新选择。'
      : error instanceof DOMException && error.name === 'NotAllowedError'
        ? '没有访问权限，请在扩展设置中检查设备授权。'
        : error instanceof Error ? error.message : '无法打开设备。';
    throw new Error(`${output.name}连接失败。${detail}`);
  }
}

async function runOutput(output: Output): Promise<void> {
  output.player.srcObject = output.destination.stream;
  await deadline(output.player.play(), 5000, `${output.name}启动超时，请在课程标签页重新开始。`);
  const problem = outputProblem(output);
  if (problem) throw new Error(problem);
}

function outputProblem(output: Output): string | undefined {
  if (output.player.sinkId !== output.deviceId) {
    return `${output.name}已断开或发生切换，请在设置中重新选择。`;
  }
  if (output.player.paused || output.player.ended || output.player.error) {
    return `${output.name}已停止输出，请检查设备后重新开始。`;
  }
  return undefined;
}

function createMeter(context: AudioContext): Meter {
  const node = context.createAnalyser();
  return { node, data: new Float32Array(node.fftSize) };
}

function level(meter: Meter): number {
  meter.node.getFloatTimeDomainData(meter.data);
  let sum = 0;
  for (const sample of meter.data) sum += sample * sample;
  const meanSquare = sum / meter.data.length;
  const decibels = 10 * Math.log10(meanSquare);
  return Math.max(0, Math.min(1, (decibels + 60) / 60));
}

async function finish(route: ActiveRoute, error?: string): Promise<RouteState> {
  if (active !== route) return terminal;
  active = null;
  terminal = error
    ? { status: 'error', title: route.title, tabId: route.tabId, error, monitorVolume: route.monitorVolume }
    : { status: 'stopped', monitorVolume: route.monitorVolume };
  const result = terminal;
  route.listeners.abort();
  await release(route.stream, route.context, Object.values(route.output));
  return result;
}

async function snapshot(): Promise<RouteState> {
  const route = active;
  if (!route) return terminal;
  if (!route.stream.active) return finish(route);
  if (route.context.state !== 'running') return finish(route, '音频处理已中断，请重新开始。');

  const problem = outputProblem(route.output.cable) ?? outputProblem(route.output.monitor);
  if (problem) return finish(route, problem);

  return {
    status: route.paused ? 'paused' : 'running',
    courseUrl: route.courseUrl,
    tabId: route.tabId,
    title: route.title,
    monitorVolume: route.monitorVolume,
    inputLevel: level(route.inputMeter),
    cableLevel: route.paused ? 0 : level(route.cableMeter),
  };
}

function watchRoute(route: ActiveRoute): void {
  const options = { signal: route.listeners.signal };
  const end = async (error?: string) => {
    if (active !== route) return;
    await finish(route, error);
    // The popup may be closed. Wake the worker so it can retire this document.
    // A concurrent stop can close the message port before the reply arrives.
    await chrome.runtime.sendMessage({ target: 'background', type: 'routeEnded' }).catch(() => undefined);
  };
  for (const track of route.stream.getAudioTracks()) {
    track.addEventListener('ended', () => { void end(); }, options);
  }
  route.context.addEventListener('statechange', () => {
    if (route.context.state !== 'running') void end('音频处理已中断，请重新开始。');
  }, options);
  const outputs = Object.values(route.output);
  for (const output of outputs) {
    const check = () => {
      const problem = outputProblem(output);
      if (problem) void end(problem);
    };
    output.player.addEventListener('pause', check, options);
    output.player.addEventListener('ended', check, options);
    output.player.addEventListener('error', () => {
      void end(`${output.name}发生音频错误，请检查设备后重新开始。`);
    }, options);
  }
  let revision = 0;
  async function checkDevices(): Promise<void> {
    const current = ++revision;
    // A driver reset can briefly hide all devices. Ignore obsolete enumerations
    // and recheck an empty or unavailable list once before ending the route.
    for (let attempt = 0; attempt < 2; attempt++) {
      const devices = await deadline(navigator.mediaDevices.enumerateDevices(), 3000, '读取设备超时。')
        .catch(() => []);
      if (active !== route || current !== revision) return;
      const ids = devices.filter((device) => device.kind === 'audiooutput' && validDeviceId(device.deviceId))
        .map((device) => device.deviceId);
      if (ids.length) {
        const missing = outputs.find((output) => !ids.includes(output.deviceId));
        if (missing) await end(`${missing.name}已断开，请在设置中重新选择。`);
        return;
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (active !== route || current !== revision) return;
      }
    }
    await end('无法确认音频输出设备，请检查设备连接和授权后重新开始。');
  }
  navigator.mediaDevices.addEventListener('devicechange', checkDevices, options);
  void checkDevices();
}

async function start(command: Extract<AudioCommand, { type: 'start' }>): Promise<RouteState> {
  if (active) return snapshot();
  const outputs: Output[] = [];
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let startupFailed = false;
  try {
    if (typeof HTMLMediaElement.prototype.setSinkId !== 'function') {
      throw new Error('当前浏览器不支持分别指定两路音频输出设备。');
    }

    const constraints: MediaTrackConstraints & {
      mandatory: { chromeMediaSource: 'tab'; chromeMediaSourceId: string };
    } = { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: command.streamId } };
    const capture = navigator.mediaDevices.getUserMedia({ audio: constraints, video: false }).then((media) => {
      if (startupFailed) stopTracks(media);
      else stream = media;
      return media;
    });
    stream = await deadline(capture, 7000, '标签页音频采集超时，请从课程页重新开始。');
    if (!stream.getAudioTracks().length) throw new Error('浏览器没有返回标签页音轨。');

    const { monitorDeviceId, cableDeviceId, monitorVolume } = command.settings;
    if (command.courseUrl) {
      const devices = await deadline(navigator.mediaDevices.enumerateDevices(), 3000, '请检查音频设备。');
      const output = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === cableDeviceId);
      if (!output || !/^CABLE (?:In 16ch|Input)(?:\s|$)/i.test(output.label)) {
        throw new Error('请在设备设置中将转送设备选为 CABLE In 16ch 或 CABLE Input。');
      }
      if (/^CABLE Input/i.test(output.label) && devices.some((d) => d.kind === 'audiooutput' && /^CABLE In 16ch/i.test(d.label))) {
        throw new Error('本机标准端点可能无声，请在设置中选择 CABLE In 16ch。');
      }
    }
    // The context only mixes audio. Each media element owns its playback sink.
    const contextOptions: AudioContextOptions & { sinkId: { type: 'none' } } = {
      latencyHint: 'interactive', sampleRate: 48_000, sinkId: { type: 'none' },
    };
    context = new AudioContext(contextOptions);
    const cable = createOutput(context, cableDeviceId, '转送设备');
    if (command.courseUrl) cable.gain.gain.value = 0;
    outputs.push(cable);
    const monitor = createOutput(context, monitorDeviceId, '监听设备');
    outputs.push(monitor);
    await Promise.all([selectOutput(cable), selectOutput(monitor)]);

    const inputMeter = createMeter(context);
    const cableMeter = createMeter(context);
    const source = context.createMediaStreamSource(stream);
    source.connect(inputMeter.node).connect(cable.gain).connect(cableMeter.node).connect(cable.destination);
    source.connect(monitor.gain).connect(monitor.destination);
    await deadline(context.resume(), 5000, '音频处理启动超时，请从课程页重新开始。');
    await Promise.all([runOutput(cable), runOutput(monitor)]);
    if (!stream.active) throw new Error('课程标签页的音频采集已结束。');

    const route = {
      stream, context, tabId: command.tabId, title: command.title, output: { cable, monitor },
      inputMeter, cableMeter, monitorVolume: normalizeVolume(monitorVolume), paused: Boolean(command.courseUrl),
      courseUrl: command.courseUrl,
      listeners: new AbortController(),
    } satisfies ActiveRoute;
    active = route;
    watchRoute(route);
    // Never forward sound from the previous page while the selected lesson is loading.
    cable.gain.gain.value = route.paused ? 0 : 1;
    monitor.gain.gain.value = route.monitorVolume;
    return snapshot();
  } catch (error) {
    startupFailed = true;
    active?.listeners.abort();
    active = null;
    await release(stream, context, outputs);
    terminal = {
      status: 'error', title: command.title, tabId: command.tabId,
      monitorVolume: normalizeVolume(command.settings.monitorVolume),
      error: error instanceof Error ? error.message : '启动音频处理失败。',
    };
    return terminal;
  }
}

async function execute(command: AudioCommand): Promise<RouteState> {
  if (command.type === 'start') return start(command);
  if (command.type === 'stop') {
    if (active) return finish(active);
    terminal = { status: 'stopped' };
    return terminal;
  }
  if (active) {
    if (command.type === 'pause' || command.type === 'resume') {
      if (command.type === 'resume' && command.courseUrl && active.courseUrl) active.courseUrl = command.courseUrl;
      active.paused = command.type === 'pause';
      active.output.cable.gain.gain.value = active.paused ? 0 : 1;
    } else if (command.type === 'volume') {
      active.monitorVolume = normalizeVolume(command.volume);
      active.output.monitor.gain.gain.value = active.monitorVolume;
    }
  }
  return snapshot();
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || message?.target !== 'offscreen') return;
  execute(message as AudioCommand).then(respond, (error: unknown) => {
    respond({ status: 'error', error: error instanceof Error ? error.message : '音频处理失败。' } satisfies RouteState);
  });
  return true;
});
