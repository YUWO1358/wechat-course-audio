import { normalizeVolume, validDeviceId } from './protocol.js';
import type { RouteSettings, RouteState } from './protocol.js';

export type AudioCommand =
  | { type: 'status' | 'stop' }
  | { type: 'pause'; preparing?: boolean }
  | { type: 'resume'; courseUrl?: string; title?: string }
  | { type: 'volume'; volume: number }
  | { type: 'start'; streamId: string; tabId: number; title: string; settings: RouteSettings; courseUrl?: string };

interface Output {
  player: HTMLAudioElement;
  destination: MediaStreamAudioDestinationNode;
  deviceId: string;
  name: string;
  gain: GainNode;
  events: AbortController;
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
  source: MediaStreamAudioSourceNode;
  cable: Output;
  virtualCable: boolean;
  monitor?: Output;
  monitorDeviceId: string;
  monitorError?: string;
  checkingMonitor?: Output;
  inputMeter: Meter;
  cableMeter: Meter;
  monitorVolume: number;
  paused: boolean;
  preparing: boolean;
  listeners: AbortController;
}

let active: ActiveRoute | null = null;
let terminal: RouteState = { status: 'stopped' };
let closing: Promise<RouteState> | undefined;
const cableRequired = '静音转送需要虚拟音频线，请在设备设置中将转送设备选为 CABLE In 16ch 或 CABLE Input。';
const cableName = /^CABLE (?:In 16ch|Input)(?:\s|$)/i;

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

function removeOutput(output: Output): void {
  output.events.abort();
  output.gain.gain.value = 0;
  output.player.pause();
  output.player.srcObject = null;
  output.player.remove();
  stopTracks(output.destination.stream);
}

async function release(source: { tabId: number; courseUrl?: string }, quiet: boolean, stream?: MediaStream,
  context?: AudioContext, cable?: Output): Promise<void> {
  if (cable) removeOutput(cable);
  // Dropping tab capture can immediately put a playing page back on the
  // system speakers. Give the worker a bounded chance to pause it first.
  if (stream) {
    try {
      await deadline(chrome.runtime.sendMessage({
        target: 'background', type: 'silenceSource', tabId: source.tabId, quiet,
        ...(source.courseUrl ? { courseUrl: source.courseUrl } : {}),
      }), 1500, '等待课程暂停超时。');
    } catch { /* An invalidated runtime must not prevent capture cleanup. */ }
  }
  stopTracks(stream);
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
  return { player, destination, deviceId, name, gain, events: new AbortController() };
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

function monitorGain(route: ActiveRoute): void {
  if (route.monitor) {
    route.monitor.gain.gain.value = route.preparing || route.checkingMonitor === route.monitor ? 0 : route.monitorVolume;
  }
}

function removeMonitor(route: ActiveRoute, error?: string): void {
  const monitor = route.monitor;
  route.monitor = undefined;
  route.checkingMonitor = undefined;
  route.monitorVolume = 0;
  route.monitorError = error;
  if (monitor) {
    removeOutput(monitor);
    try { route.source.disconnect(monitor.gain); } catch { /* The graph may already be closed. */ }
  }
}

function watchOutput(output: Output, failed: (reason: string) => void): void {
  const options = { signal: output.events.signal };
  const check = () => {
    const problem = outputProblem(output);
    if (problem) failed(problem);
  };
  output.player.addEventListener('pause', check, options);
  output.player.addEventListener('ended', check, options);
  output.player.addEventListener('error', () => failed(`${output.name}发生音频错误，请检查设备。`), options);
}

function lostMonitor(route: ActiveRoute, output: Output, reason: string): void {
  if (route.monitor !== output || active !== route) return;
  removeMonitor(route, reason);
  // A custom manual sink could itself be a speaker. Never describe this
  // route as silent while it is still playing to an unverified output.
  if (!route.virtualCable) void end(route, cableRequired);
}

async function setVolume(route: ActiveRoute, volume: number): Promise<void> {
  if (volume === 0) {
    if (!route.virtualCable) route.cable.gain.gain.value = 0;
    removeMonitor(route);
    return;
  }
  if (route.monitor && route.monitorVolume > 0) {
    route.monitorVolume = volume;
    monitorGain(route);
    return;
  }
  removeMonitor(route);
  const id = route.monitorDeviceId;
  if (!validDeviceId(id) || id === route.cable.deviceId) {
    route.monitorError = '请先在设备设置中选择独立的听课设备。';
    return;
  }
  let output: Output | undefined;
  try {
    const monitor = createOutput(route.context, id, '监听设备');
    output = monitor;
    route.monitor = monitor;
    route.source.connect(monitor.gain).connect(monitor.destination);
    const devices = await deadline(navigator.mediaDevices.enumerateDevices(), 3000, '读取监听设备超时。');
    if (route.monitor !== monitor) return;
    if (!devices.some(d => d.kind === 'audiooutput' && d.deviceId === id && !cableName.test(d.label))) {
      throw new Error('监听设备不可用，请在设置中重新选择。');
    }
    await selectOutput(monitor);
    if (route.monitor !== monitor) return;
    await runOutput(monitor);
    if (route.monitor !== monitor) return;
    watchOutput(monitor, (reason) => lostMonitor(route, monitor, reason));
    route.monitorVolume = volume;
    monitorGain(route);
  } catch (error) {
    if (active !== route || route.monitor !== output) return;
    removeMonitor(route, error instanceof Error ? error.message : '无法启动监听设备。');
  }
}

function finish(route: ActiveRoute, error?: string): Promise<RouteState> {
  if (active !== route) return closing ?? Promise.resolve(terminal);
  active = null;
  terminal = error
    ? { status: 'error', title: route.title, tabId: route.tabId, error, monitorVolume: route.monitorVolume }
    : { status: 'stopped', monitorVolume: route.monitorVolume };
  const result = terminal;
  route.listeners.abort();
  const quiet = route.monitorVolume === 0;
  removeMonitor(route);
  // A concurrent status/stop must not let the worker close the document
  // while the request to pause the source is still outstanding.
  closing = release(route, quiet, route.stream, route.context, route.cable)
    .then(() => result).finally(() => { closing = undefined; });
  return closing;
}

async function end(route: ActiveRoute, error?: string): Promise<void> {
  if (active !== route) return;
  await finish(route, error);
  // The popup may be closed. Wake the worker so it can retire this document.
  await chrome.runtime.sendMessage({ target: 'background', type: 'routeEnded' }).catch(() => undefined);
}

async function snapshot(): Promise<RouteState> {
  const route = active;
  if (!route) return closing ?? terminal;
  if (!route.stream.active) return finish(route);
  if (route.context.state !== 'running') return finish(route, '音频处理已中断，请重新开始。');

  const problem = outputProblem(route.cable);
  if (problem) return finish(route, problem);
  if (route.monitor && route.monitorVolume > 0) {
    const failure = outputProblem(route.monitor);
    if (failure) removeMonitor(route, failure);
  }
  if (!route.virtualCable && !route.monitor) return finish(route, cableRequired);

  return {
    status: route.paused ? 'paused' : 'running',
    courseUrl: route.courseUrl,
    tabId: route.tabId,
    title: route.title,
    monitorVolume: route.monitorVolume,
    monitorError: route.monitorError,
    inputLevel: level(route.inputMeter),
    cableLevel: route.paused ? 0 : level(route.cableMeter),
  };
}

function watchRoute(route: ActiveRoute): void {
  const options = { signal: route.listeners.signal };
  for (const track of route.stream.getAudioTracks()) {
    track.addEventListener('ended', () => { void end(route); }, options);
  }
  route.context.addEventListener('statechange', () => {
    if (route.context.state !== 'running') void end(route, '音频处理已中断，请重新开始。');
  }, options);
  watchOutput(route.cable, (reason) => { void end(route, reason); });
  let revision = 0;
  async function checkDevices(): Promise<void> {
    const current = ++revision;
    const monitor = route.monitor;
    route.checkingMonitor = monitor;
    monitorGain(route);
    // A driver reset can briefly hide all devices. Ignore obsolete enumerations
    // and recheck an empty or unavailable list once before ending the route.
    for (let attempt = 0; attempt < 2; attempt++) {
      const devices = await deadline(navigator.mediaDevices.enumerateDevices(), 3000, '读取设备超时。')
        .catch(() => []);
      if (active !== route || current !== revision) return;
      const outputs = devices.filter((device) => device.kind === 'audiooutput' && validDeviceId(device.deviceId));
      if (outputs.length) {
        const cable = outputs.find(device => device.deviceId === route.cable.deviceId);
        const failure = outputProblem(route.cable);
        if (failure) await end(route, failure);
        else if (!cable) await end(route, '转送设备已断开，请在设置中重新选择。');
        else if (route.virtualCable && !cableName.test(cable.label)) await end(route, cableRequired);
        else if (monitor && route.monitor === monitor) {
          if ((route.monitorVolume && outputProblem(monitor))
            || !outputs.some(device => device.deviceId === monitor.deviceId && !cableName.test(device.label))) {
            lostMonitor(route, monitor, '监听设备已断开，请在设置中重新选择。');
          } else {
            route.checkingMonitor = undefined;
            monitorGain(route);
          }
        }
        return;
      }
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (active !== route || current !== revision) return;
      }
    }
    await end(route, '无法确认音频输出设备，请检查设备连接和授权后重新开始。');
  }
  navigator.mediaDevices.addEventListener('devicechange', checkDevices, options);
  void checkDevices();
}

async function start(command: Extract<AudioCommand, { type: 'start' }>): Promise<RouteState> {
  if (active) return snapshot();
  let cable: Output | undefined;
  let context: AudioContext | undefined;
  let stream: MediaStream | undefined;
  let startupFailed = false;
  try {
    if (typeof HTMLMediaElement.prototype.setSinkId !== 'function') {
      throw new Error('当前浏览器不支持指定音频输出设备。');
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
    const devices = await deadline(navigator.mediaDevices.enumerateDevices(), 3000, '请检查音频设备。');
    const output = devices.find((d) => d.kind === 'audiooutput' && d.deviceId === cableDeviceId);
    if (!output || !validDeviceId(cableDeviceId)) throw new Error('转送设备已断开，请在设置中重新选择。');
    const virtualCable = cableName.test(output.label);
    if (!virtualCable && (command.courseUrl || !monitorVolume)) throw new Error(cableRequired);
    if (command.courseUrl && /^CABLE Input/i.test(output.label)
      && devices.some((d) => d.kind === 'audiooutput' && /^CABLE In 16ch/i.test(d.label))) {
      throw new Error('本机标准端点可能无声，请在设置中选择 CABLE In 16ch。');
    }
    // The context only mixes audio. Each media element owns its playback sink.
    const contextOptions: AudioContextOptions & { sinkId: { type: 'none' } } = {
      latencyHint: 'interactive', sampleRate: 48_000, sinkId: { type: 'none' },
    };
    context = new AudioContext(contextOptions);
    cable = createOutput(context, cableDeviceId, '转送设备');
    await selectOutput(cable);

    const inputMeter = createMeter(context);
    const cableMeter = createMeter(context);
    const source = context.createMediaStreamSource(stream);
    source.connect(inputMeter.node).connect(cable.gain).connect(cableMeter.node).connect(cable.destination);
    await deadline(context.resume(), 5000, '音频处理启动超时，请从课程页重新开始。');
    await runOutput(cable);
    if (!stream.active) throw new Error('课程标签页的音频采集已结束。');

    const route: ActiveRoute = {
      stream, context, tabId: command.tabId, title: command.title, source, cable, virtualCable,
      inputMeter, cableMeter, monitorDeviceId, monitorVolume: 0, paused: Boolean(command.courseUrl),
      courseUrl: command.courseUrl, preparing: Boolean(command.courseUrl),
      listeners: new AbortController(),
    };
    active = route;
    watchRoute(route);
    if (monitorVolume > 0) await setVolume(route, normalizeVolume(monitorVolume));
    if (active !== route) return snapshot();
    // Never forward the previous page while loading a lesson, or play a
    // custom speaker if the requested monitor could not open.
    if (!route.paused && (virtualCable || route.monitor)) cable.gain.gain.value = 1;
    return snapshot();
  } catch (error) {
    startupFailed = true;
    const detail = error instanceof Error ? error.message : '启动音频处理失败。';
    if (active) return finish(active, detail);
    await release(command, command.settings.monitorVolume === 0, stream, context, cable);
    terminal = {
      status: 'error', title: command.title, tabId: command.tabId,
      monitorVolume: normalizeVolume(command.settings.monitorVolume),
      error: detail,
    };
    return terminal;
  }
}

async function execute(command: AudioCommand): Promise<RouteState> {
  if (closing) return closing;
  if (command.type === 'start') return start(command);
  if (command.type === 'stop') {
    if (active) return finish(active);
    terminal = { status: 'stopped' };
    return terminal;
  }
  if (active) {
    if (command.type === 'pause' || command.type === 'resume') {
      if (command.type === 'resume' && command.courseUrl && active.courseUrl) active.courseUrl = command.courseUrl;
      if (command.type === 'resume' && command.title && active.courseUrl) active.title = command.title;
      active.paused = command.type === 'pause';
      active.preparing = command.type === 'pause' && !!command.preparing;
      active.cable.gain.gain.value = active.paused ? 0 : 1;
      monitorGain(active);
    } else if (command.type === 'volume') {
      await setVolume(active, normalizeVolume(command.volume));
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
