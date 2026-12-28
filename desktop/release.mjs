// Build self-contained guides. No CDN, remote analytics or file:// module
// loading. Export only the four named artifacts and the common prompt catalog.
import { createReadStream } from 'node:fs';
import { readFile, writeFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { clients, prompts, promptText, resources, installHelp } from './ui/prompts.js';

const [, , mode, folder, destination] = process.argv;
if (!folder || !['--guide','--portal','--offline'].includes(mode) || (mode==='--offline' && !destination))
  throw new Error('Use --guide <bin>, --portal <release>, or --offline <release> <guide output>.');
const root=resolve(folder), portal=mode==='--portal',offline=mode==='--offline';
const showVideo=portal||offline;
const read=file=>readFile(new URL(file,import.meta.url),'utf8');
const version=(await read('CourseDesk.csproj')).match(/<Version>([\w.-]+)<\/Version>/)?.[1];
if (!version) throw new Error('Missing version.');
const app='wechat-course-audio-desktop-v'+version+'-windows-x64.zip';
const model='CourseDesk-Qwen3-ASR-0.6B-int8-v1.zip';
const bundle='CourseDesk-v'+version+'-windows-x64-offline.zip';
const movie='CourseDesk-入门实录.mp4', sub='CourseDesk-入门实录.srt';
const guide=portal?'下载与使用.html':'开始使用.html', promptFile='AI-功能提示词.txt';
const hashes=new Map();
async function measure(name) {
  const file=join(root,name), sha=createHash('sha256');
  for await (const block of createReadStream(file)) sha.update(block);
  const bytes=(await stat(file)).size;
  if (!bytes) throw new Error('Empty file '+name);
  hashes.set(name,{size:bytes>1048576?(bytes/1048576).toFixed(1)+' MiB':Math.ceil(bytes/1024)+' KiB',hash:sha.digest('hex')});
}
const catalog=['课程音频转送工作台 v'+version+'  ·  '+prompts.length+' 项 AI 提示词',
  '请选择一条完整提示词，直接复制给自己的 AI。首次接入优先用「开始使用.html」或首页的「下载与 AI 配置」生成本机路径。下方连接示例默认只读。控制录课时，请按需要单独选择查询与控制模式。',
  ...prompts.flatMap((p,i)=>['━'.repeat(38)+'\n'+String(i+1).padStart(2,'0')+'　'+p.group+'　/　'+p.name,promptText(p.id)]),
  '附录　其他客户端与权限的连接提示词',
  ...clients.flatMap(([client,name])=>[false,true].filter(c=>client!=='codex'||c).map(control=>
    name+'　/　'+(control?'查询与控制':'只读')+'\n\n'+promptText('connect',{client,control})))];
if (!offline) await writeFile(join(root,promptFile),'\ufeff'+catalog.join('\n\n').replaceAll('\n','\r\n')+'\r\n');
if (portal) {
  for (const name of [app,model,movie,sub,promptFile]) await measure(name);
  if (await stat(join(root,bundle)).catch(()=>false)) await measure(bundle);
} else if (offline) {
  for (const name of [model,movie,sub]) await measure(name);
}

const inlined=async file=>(await read(file)).replace(/^import .*?;\r?\n/gm,'').replace(/^export /gm,'').replaceAll('\r\n','\n');
const logic=`'use strict';
${await inlined('ui/prompts.js')}
${await inlined('ui/prompt-view.js')}
let command='';
if (!${portal} && location.protocol==='file:' && !location.hostname && /^\\/[a-z]:\\//i.test(location.pathname)) {
  try {command=decodeURIComponent(location.pathname.slice(1,location.pathname.lastIndexOf('/')+1)).replaceAll('/','\\\\')+'CourseDesk.exe';}catch{}
}
const box=document.getElementById('promptBox');
const mounted=mountPrompts(box,{command,showPath:true});
for (const item of document.querySelectorAll('[data-prompt]')) item.addEventListener('click',()=>{
  mounted.choose(item.dataset.prompt,item.dataset.permission);
  document.getElementById('ai').scrollIntoView();
  document.getElementById('promptTask').focus({preventScroll:true});
});
for (const jump of document.querySelectorAll('[data-jump]')) jump.addEventListener('click',()=>{
  const v=document.querySelector('video');
  v.currentTime=Number(jump.dataset.jump);
  v.scrollIntoView({block:'center'});
  v.play().catch(()=>{});
});
const sample=document.getElementById('sample');
const lesson=document.querySelector('[data-jump][aria-label$="搜索与回听"]');
if (lesson) {
  const replay=document.getElementById('sampleReplay');
  replay.hidden=false;
  replay.onclick=()=>lesson.click();
}
const choices=sample.querySelectorAll('[data-answer]');
for (const choice of choices) choice.addEventListener('click',()=>{
  for (const btn of choices) btn.setAttribute('aria-pressed',String(btn===choice));
  const result=sample.querySelector('[role=status]');
  const feedback=choice.dataset.answer==='-1'?'答对了。':choice.dataset.answer==='1'?'留意相减的顺序。':'实测温度和目标温度不相等。';
  result.textContent=feedback+'25 − 26 = −1 °C。负号表示实测温度已比目标高 1 °C。';
});
`;
if (/^import |^export |<\/script>/im.test(logic)) throw new Error('Offline inline dependency check failed.');
const signature=createHash('sha256').update(logic).digest('base64');
const label=name=>hashes.get(name).size;
const chip=(id,title)=>`<button class="link" data-prompt="${id}">${title} ↗</button>`;
const sidebar=portal?
  `<aside class="downloads">
    <a class="button primary" href="${app}" download>下载桌面版 <small>${label(app)}</small></a>
    <a class="button model" href="${model}" download>离线模型包 <small>${label(model)}</small></a>
    ${hashes.has(bundle)?`<a class="button bundle" href="${bundle}" download>下载离线整包 <small>约 ${Math.round(parseFloat(label(bundle)))} MiB</small></a>
    <p>桌面版可按需加装模型。离线整包已含程序、模型和视频，选它即可一次备齐。</p>`:'<p>主程序完整解压。仅在离线安装语音模型时需要第二个文件，保留 ZIP 格式。</p>'}
    <a href="SHA256SUMS.txt" download>查看 SHA-256 校验清单</a>
  </aside>`:
  `<aside class="downloads"><b>${offline?'离线整包已解压':'已解压桌面版'}</b><p>在当前文件夹打开 <strong>CourseDesk.exe</strong>。请保留同级的 ui 和 runtimes 文件夹。</p>
    ${offline?'<p>模型 ZIP 保留原样。要离线转写时，点「下载与 AI 配置 → 本地模型 → 导入离线包」，确认文件后等待校验。</p>':''}
    <a class="button primary" href="#ai">按本机路径配置 AI</a><a href="README.md">完整使用说明</a></aside>`;
// The first cue of each chapter includes its number and title on a line
// by itself. Only allow plain chapter titles to be embedded as HTML.
const chapterData=showVideo?(await readFile(join(root,sub),'utf8')).replaceAll('\r',''):'';
const chapters=Array.from(chapterData.matchAll(/^(\d\d):(\d\d):(\d\d),(\d{3}) --> [^\n]+\n(\d\d)　([\p{L}\p{N} ·]{2,24})\n/gmu),
  ([,h,m,s,ms,n,title])=>`<button class="link" data-jump="${+h*3600+ +m*60+ +s+ +ms/1000}" aria-label="${n} ${title}">${m}:${s}　${title}</button>`);
const video=showVideo?`<section id="watch">
    <div class="eyebrow">操作演示</div><h2>跟着实录走一遍</h2>
    <p>使用隔离示例课程。画面已配中文字幕，全程无声。需要停下来操作时，可按空格暂停。</p>
    <video controls muted playsinline preload="metadata" aria-label="课程工作台中文字幕实录" src="${movie}"></video>
    ${chapters.length?`<nav class="jump" aria-label="跳到视频章节">${chapters.join("")}</nav>`:""}
    <div class="bar"><a href="${movie}" download>下载实录 · ${label(movie)}</a><a href="${sub}" download>另存 SRT 字幕</a></div>
  </section>`:'';
const checks=portal?`<details><summary>如何核对下载的文件</summary><p>在下载目录中打开 PowerShell，用 <code>Get-FileHash -LiteralPath '.\\文件名' -Algorithm SHA256</code> 计算摘要，把「文件名」换为实际名称，再比对可信分发者提供的 SHA-256。出现差异时请重新获取。</p>
  ${[...hashes.entries()].map(([name,info])=>`<p><b>${name}</b><br><code>${info.hash}</code></p>`).join('')}</details>`:'';
const page=`<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; media-src 'self' file:; style-src 'unsafe-inline'; script-src 'sha256-${signature}'; base-uri 'none'; form-action 'none'">
<title>课程音频转送 · ${portal?'下载与使用':'开始使用'}</title>
<style>
:root{color-scheme:light;--ink:#13283c;--muted:#516475;--paper:#f1f6f9;--card:#fff;--rule:#dce6eb;--blue:#005bbf;--green:#006a5a;--pale:#e8f3fd;--action:#095dbb}
@media(prefers-color-scheme:dark){:root{color-scheme:dark;--ink:#f3f8ff;--muted:#b4c3d1;--paper:#101921;--card:#182631;--rule:#384857;--blue:#8cc2ff;--green:#71dcca;--pale:#24394e;--action:#1463b7}}
*{box-sizing:border-box}[hidden]{display:none!important}body{background:var(--paper);color:var(--ink);margin:0;font:16px/1.72 "Segoe UI","Microsoft YaHei UI","Microsoft YaHei",sans-serif}
header,main,footer{width:min(1080px,91vw);margin:auto}header,.bar,.promptButtons,nav{display:flex;align-items:center;flex-wrap:wrap;gap:12px 23px}
header{justify-content:space-between;padding:21px 0;font-size:15px}header b{font-size:18px}header b span{color:var(--blue);margin-right:8px}a,.link{color:var(--blue);text-decoration:none}a:hover,.link:hover{text-decoration:underline}
h1,h2,h3,p{margin:0}h1{font-size:clamp(34px,4.8vw,54px);line-height:1.23;letter-spacing:-.032em;margin:10px 0 19px}h2{font-size:clamp(23px,2.7vw,31px);line-height:1.33;margin:3px 0 12px}h3{font-size:18px;margin:7px 0}
p,small{color:var(--muted)}p{margin:7px 0 15px}a small{color:inherit;font-weight:400;margin-left:8px}strong{font-weight:650;color:var(--ink)}code{overflow-wrap:anywhere;font-size:.92em}
section{scroll-margin-top:15px;background:var(--card);border-radius:22px;margin:0 0 20px;padding:clamp(21px,3.3vw,40px);border:1px solid var(--rule)}
.hero{display:grid;grid-template-columns:1.55fr 1fr;gap:6%;align-items:center;padding-block:clamp(25px,4.25vw,52px);background:linear-gradient(112deg,var(--card) 35%,var(--pale))}
.eyebrow{color:var(--green);font-size:14px;font-weight:650;letter-spacing:.04em}.bar{font-size:15px;margin-top:17px}
.downloads{padding:20px 23px;border:1px solid var(--rule);background:var(--card);border-radius:16px;font-size:14px;overflow-wrap:anywhere}.downloads p{margin:10px 0}.downloads b{font-size:18px}
.button,button,select,input,textarea{background:var(--card);color:var(--ink);font:inherit;border-radius:10px;padding:9px 13px;border:1px solid var(--rule);min-width:0}button,.button{cursor:pointer;font-size:15px;font-weight:600}
.button{display:flex;width:100%;justify-content:space-between;align-items:center;margin-bottom:10px;padding:12px 16px}
.button:hover,button:hover:not(.link){box-shadow:0 0 0 2px var(--blue);text-decoration:none}.primary{background:var(--action);color:white;border-color:var(--action)}
:focus-visible{outline:3px solid var(--blue);outline-offset:3px}button:disabled{opacity:.5;cursor:default}.link{border:0;padding:0}
.grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:26px}.grid div{padding:14px 0 0;border-top:1px solid var(--rule)}.grid p{font-size:15px}
.grid span{font-variant-numeric:tabular-nums;color:var(--green);font-weight:600}
#sample{margin:20px 0;padding:clamp(15px,2vw,24px);background:var(--paper);border-left:4px solid var(--green);border-radius:0 12px 12px 0}
#sample .bar{gap:12px;margin:8px 0}#sample [data-answer]{min-width:80px;font-variant-numeric:tabular-nums}
#sample [aria-pressed=true]{border-color:var(--action);background:var(--action);color:white}
#sample [role=status]{color:var(--ink);margin:0}#sample .source{margin:12px 0 0;font-size:14px}#sampleReplay{background:transparent;margin-left:8px}
.promptView{border-top:1px solid var(--rule);margin-top:18px;padding-top:17px}.promptFields{display:grid;grid-template-columns:1.25fr 1fr;gap:17px}
label,summary{font-size:15px;font-weight:600}label{display:block;margin-bottom:12px}select,input,textarea{display:block;width:100%;font-size:15px;font-weight:400;margin-top:5px}
textarea{min-height:190px;line-height:1.8;resize:vertical;padding:15px 18px;background:var(--paper)}.promptButtons{justify-content:flex-end;gap:13px;margin-top:16px}.promptResult{margin-right:auto;color:var(--green)}.promptTotal{float:right;color:var(--muted);font-weight:400}.promptInfo{font-size:14px;margin:0 0 12px}
details{border-top:1px solid var(--rule);padding-top:15px;margin-top:20px}summary{cursor:pointer}.jump{margin-top:14px;gap:6px 24px}.jump button{font-size:15px;font-variant-numeric:tabular-nums}video{display:block;max-height:76vh;width:100%;background:#101921;border-radius:13px;aspect-ratio:16/9}
footer{font-size:14px;color:var(--muted);padding:5px 0 34px}footer a{margin-right:18px}
@media(max-width:750px){header{padding-block:14px;font-size:14px}.hero,.grid,.promptFields{grid-template-columns:1fr;gap:13px}main,header,footer{width:94vw}.hero{background:var(--card)}p{font-size:15px}button{max-width:100%}section{border-radius:14px}nav{gap:15px}.grid div{padding-top:9px}.downloads{padding:14px}.promptFields{gap:0}textarea{font-size:14px}.promptButtons{justify-content:start}}
</style></head>
<body>
<header><b><span>CourseDesk</span> 课程音频转送</b><nav><a href="#steps">开始使用</a><a href="#ai">AI 提示词</a>${showVideo?'<a href="#watch">实录教学</a>':''}<a href="#study">教材示例</a><a href="#more">安装帮助</a><a href="#issues">安装问题</a></nav></header>
<main>
<section class="hero"><div>
  <div class="eyebrow">Windows x64　/　v${version}</div>
  <h1>从看课到录音，<br>再到可回听的原文。</h1>
  <p>识别课次，核对录音缺口，按顺序整理。已经存好的 WAV 可以直接补稿，微信原文和本地转写分别保留。</p>
  <div class="bar"><a href="#ai">使用 ${prompts.length} 条 AI 提示词 ↓</a>${showVideo?'<a href="#watch">看字幕实录 ↓</a>':'<a href="#steps">选转写方式 ↓</a>'}</div>
</div>${sidebar}</section>
<section id="steps"><div class="eyebrow">开始使用</div><h2>先选课程库，再选转写方式</h2>
<p>升级前先完成任务，退出旧版。将主程序完整解压到新的固定文件夹，打开 <strong>CourseDesk.exe</strong>，在首页「下载与 AI 配置」选择笔记库。新装默认「跟随系统」，正常联网就能开始。首次录课建议先试一节短课。</p>
<div class="grid">
  <div><span>01　已有录音</span><h3>直接补缺失原文</h3><p>安装模型后到「课程库」选择一门课。在「已有录音」中选整课或一讲，点「补缺失原文」。保留已录 WAV 和微信稿。录音须有工作台可核对的课次和时间记录。</p>${chip('missing','获取补稿提示词')}</div>
  <div><span>02　新录课程</span><h3>识别、选课、整理</h3><p>在内置浏览器登录，打开回放或目录，点「识别课程」。核对课次后选择微信、微信优先并本地补稿，或同济回放的独立本地转写。点「开始整理」。</p>${chip('hybrid','获取整课提示词')}</div>
  <div><span>03　复习</span><h3>查原文，听原音</h3><p>在「录制任务」看转写进度。重启后可点「继续转写」。进入「笔记库」，输入关键词，按来源筛选。点击命中的段落回听，可切换到 1.5 倍。微信稿缺时间时从片段开头试听。</p>${chip('search','获取回听提示词')}</div>
</div></section>
<section id="ai"><div class="eyebrow">我的 AI　/　${prompts.length} 项功能</div><h2>选一项任务，复制给自己的 AI</h2>
<p>首次使用先选「连接我的 AI」。到工作台首页也可以按当前电脑的真实路径生成配置。MCP 是让 AI 调用软件工具的协议。需要支持本地 stdio 的客户端。普通网页聊天可提供操作指引。</p>
<div id="promptBox"></div><noscript>浏览器未运行脚本，请使用下方的完整 TXT。</noscript>
<div class="bar"><a href="${promptFile}" download>下载全部提示词 · TXT</a>${chip('verify','检查 AI 连接')}</div>
<details><summary>如何检查接入结果</summary><p>先在工作台「设置 → 连接 AI 客户端 → 接入与自检」验证本机服务。再让你的 AI 调用 mcp_status 核对版本和权限。需要它帮忙录课时，选择查询与控制，并由你在工作台开启「本机 MCP 控制」。新版换目录后记得更新客户端路径。</p>
<p>只将控制权限交给可信客户端。提示词中若有路径或课名，复制前先核对。课程名、进度和文件信息可能进入 AI 对话。请自己完成登录，不提供密码或验证码。</p></details>
</section>
${video}
<section id="more"><div class="eyebrow">安装帮助</div><h2>只安装这次要用的组件</h2>
<p><strong>正常联网即可</strong>　首次使用保留「跟随系统」，无需额外配置网络。升级保留原有偏好。遇到问题时再看<a href="#issues">安装排障</a>。</p>
<p><strong>桌面版</strong>　需要 64 位 Windows、.NET Framework 4.8 及 WebView2。缺少组件时可从下方官方入口获取。可信的解压目录中可以运行只读检查 <code>.\\Test-CourseDesk.ps1 -Json</code>，核对文件清单和运行环境。脚本受限时可让 AI 手工检查。</p>
<p><strong>本地转写</strong>　打开「下载与 AI 配置 → 本地模型」，在线下载，或导入分发包里的原始模型 ZIP。校验后可断网识别已录音频。引擎使用本机 CPU，无需 API 密钥。加载失败时同时检查 x64 VC++ 运行库。${chip('model','获取模型提示词')}</p>
<p><strong>微信转写</strong>　准备已登录的微信输入法 AI 录音笔、Windows 简体中文文字识别和 VB-CABLE，保持录音笔窗口可见。微信录课会临时切换音频设备，自动导出原文会替换剪贴板。请关闭其他有声应用。${chip('wechatSetup','获取环境提示词')}</p>
<div class="bar">${resources.map(([title,url])=>`<a target="_blank" rel="noopener noreferrer" href="${url}">${title} ↗</a>`).join('')}</div>
${checks}
</section>
<section id="issues"><div class="eyebrow">安装帮助　/　排障</div><h2>安装过程中可能碰到的问题</h2>
<p>根据现象选一项。点开完整提示词后，先看清步骤，再复制给自己的 AI。这里不会修改本机设置。</p>
${installHelp.map(([id,title,detail])=>`<article><h3>${title}</h3><p>${detail}</p>${chip(id,'查看完整提示词')}</article>`).join('')}
</section>
<section id="study"><div class="eyebrow">进阶复习</div><h2>把导出资料整理成复习教材</h2>
<p>工作台会把复习笔记、转录原文和录音分开保存。需要带目录的 PDF、自测和回听网页时，可以让能在本机读写文件的 AI 用这些资料先做一节样章。核对课次与原音后再整理成册。</p>
<article id="sample" aria-labelledby="sampleTitle">
  <div class="eyebrow">示例课　/　自动控制原理</div>
  <h3 id="sampleTitle">闭环控制中，误差的正负表示什么？</h3>
  <p>示例课把误差定义为目标值减去实测值。目标温度是 25 °C，实测为 22 °C，误差就是 25 − 22 = 3 °C。正号表示实测温度还低于目标。</p>
  <p id="question"><strong>换个条件试试</strong>　目标仍是 25 °C，实测变成 26 °C。现在的误差是多少？</p>
  <div class="bar" role="group" aria-labelledby="question">
    <button type="button" data-answer="1" aria-pressed="false">1 °C</button>
    <button type="button" data-answer="0" aria-pressed="false">0 °C</button>
    <button type="button" data-answer="-1" aria-pressed="false">−1 °C</button>
  </div>
  <p role="status" aria-live="polite"></p>
  <noscript><p>25 − 26 = −1 °C。实测比目标高 1 °C。</p></noscript>
  <p class="source">例题取自示例课第一讲 00:00:24 附近，自测题为改编。<button type="button" id="sampleReplay" class="link" hidden>看实录中的回听操作 ↗</button></p>
</article>
${chip('textbook','获取教材整理提示词')}
</section></main><footer>仅处理获授权的课程。请遵守随附的个人非商业使用许可，分享请使用作者的正式发布页。请勿上传账号、用户配置或私人课程资料。<br>
<a href="https://huggingface.co/csukuangfj2/sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25/tree/68818b2313fe77bd06f6a7c5068ff3ef59d02b8a" rel="noreferrer">ONNX 模型来源</a><a href="https://github.com/k2-fsa/sherpa-onnx" rel="noreferrer">sherpa-onnx</a></footer>
<script>${logic}</script></body></html>
`;
const output=offline?resolve(destination):join(root,guide);
await writeFile(output,page);
if (portal) {
  await measure(guide);
  await writeFile(join(root,'SHA256SUMS.txt'),[...hashes.entries()].map(([name,info])=>info.hash+'  '+name).join('\n')+'\n');
}
console.log(output);
