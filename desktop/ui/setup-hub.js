import { mountPrompts } from './prompt-view.js?v=0.4.0.18';
import { resources, installHelp } from './prompts.js?v=0.4.0.18';

const get=id=>document.getElementById(id);
const make=(tag,text='',cls='')=>{
  const node=document.createElement(tag);node.className=cls;node.textContent=text;return node;
};
const size=bytes=>Math.ceil((bytes||0)/1048576)+' MiB';

export function setupHub({config,speech,call,notice,choose,getFolder,refresh}) {
  const dialog=get('setupHub'),title=make('h2','下载与 AI 配置');
  title.id='hubTitle';
  const actions=make('div','','hubHeader'),close=make('button','完成','secondary');
  close.id='closeHub';close.onclick=()=>dialog.close();
  actions.append(title,close);
  const error=make('p','','hubAlert');error.setAttribute('role','status');
  const tabs=make('nav','','hubTabs'),panels={},buttons={};
  dialog.append(actions,tabs,error);
  let active='start',changed=false,operation='',status={},lastValue;
  function action(text,handler,primary=false) {
    const btn=make('button',text,primary?'primary':'secondary');
    btn.type='button';
    btn.onclick=async()=>{
      error.textContent='';
      try {await handler();} catch(e){error.textContent=e.message;}
    };
    return btn;
  }
  for (const [key,name] of [['start','首次使用'],['model','本地模型'],['prompts','AI 提示词'],['downloads','下载与依赖'],['help','安装问题']]) {
    const button=action(name,()=>open(key));button.id='tab-'+key;buttons[key]=button;
    const section=make('section','','hubSection');section.id='hub-'+key;section.hidden=true;
    button.setAttribute('aria-controls',section.id);section.setAttribute('aria-labelledby',button.id);
    panels[key]=section;tabs.append(button);dialog.append(section);
  }
  const row=(head,description,...items)=>{
    const line=make('div','','line'),info=make('div');
    info.append(make('strong',head),typeof description==='string'?make('p',description):description);
    line.append(info,...items);return line;
  };
  const folder=make('p'),model=make('p');
  const intro=make('div','','panel');
  const select=action('选择文件夹',async()=>{await choose();folder.textContent=getFolder()||'还没有选择本地笔记库。';changed=true;});
  const connect=action('接入与自检',()=>{dialog.close();get('mcpSetupOpen').click();});
  intro.append(
    row('1　选择你的笔记库',folder,select),
    row('2　选好转写方式',model,action('管理模型',()=>open('model'))),
    row('3　让自己的 AI 帮忙','先复制连接提示词，再按需要选择录课、补稿或复习。也可以手动操作工作台。',
      action('选提示词',()=>{promptView.choose();open('prompts');},true),connect)
  );
  panels.start.append(make('h3','在这台电脑上开始使用'),intro,
    make('p','默认使用「跟随系统」，正常联网就能开始。用自己的账号登录课程平台，打开回放或目录，点「识别课程」。在课程库核对范围后再开始整理。'),
    make('p','微信转写需微信输入法 AI 录音笔、简体中文 OCR 文字识别和 VB-CABLE。仅转写已有 WAV 或独立录制同济回放时可以跳过这三项。'),
    make('p','升级请先结束任务并退出旧版，完整解压到新目录。AI 已连接旧目录时，请按新版路径更新配置。'));
  const modelHeading=make('h3','Qwen3-ASR 0.6B · INT8'),indicator=make('span','','modelState');
  modelHeading.append(indicator);
  const info=make('p'),history=make('p'),bar=make('progress'),tools=make('div','','modelActions');
  history.setAttribute('role','status');bar.hidden=true;bar.setAttribute('aria-label','下载或校验进度');
  const download=action('在线下载',()=>install('online'),true);
  const offline=action('导入离线包',()=>install('offline'));
  const verify=action('校验模型',()=>install('verify'));
  const stop=action('暂停',async()=>{
    if (!operation) return;
    stop.disabled=true;
    try {await call('speechStop');} finally {stop.disabled=false;}
  });
  download.id='downloadModel';offline.id='importModel';verify.id='verifyModel';stop.id='stopModel';
  const panel=make('div','','panel modelPanel');
  tools.append(download,offline,verify,stop);
  const speed=make('select');speed.id='speechPerformance';speed.setAttribute('aria-label','本地识别并行度');
  const single=make('option','单路 · 4 线程'),dual=make('option','双路 · 各 2 线程');
  single.value='single';dual.value='dual';speed.append(single,dual);
  speed.value=speech.parallel?'dual':'single';
  const why=make('p');
  speed.onchange=()=>{speech.parallel=speed.value==='dual';paint();};
  panel.append(modelHeading,info,bar,history,tools,row('批量识别',why,speed));
  panels.model.append(panel,make('h3','已有录音可以直接补稿'),
    make('p','在课程库选择课程，找到「已有录音 · 本地转写」。补缺失原文会跳过已有原文的片段，生成独立本地稿会保留两种来源。'),
    make('p','识别在本机 CPU 上运行，直接处理原始 WAV，按段保存。关闭软件后可在「录制任务」继续。新录同济回放时，选择「独立本地转写」可以跳过微信。'),
    make('p','在线下载仅从固定的模型来源获取文件，完成后核对 SHA-256。下载中断后可再次点击续传。离线包请直接选择 ZIP，无需解压。'));
  const promptView=mountPrompts(panels.prompts,{command:config.mcpCommand});
  const fixes=make('div','','panel');
  for (const [id,title,detail] of installHelp) {
    const link=action('查看提示词',async()=>{
      promptView.choose(id);
      await open('prompts');
      get('promptText').focus({preventScroll:true});
    });
    link.dataset.prompt=id;
    link.setAttribute('aria-label',title+' · 查看提示词');
    fixes.append(row(title,detail,link));
  }
  panels.help.append(make('h3','安装过程中可能碰到的问题'),
    make('p','先按现象选一项。点击「查看提示词」核对步骤，再复制给你的 AI。这里不会自动改动网络或安装组件。'),fixes);
  const urlField=make('input');urlField.readOnly=true;urlField.setAttribute('aria-label','官方地址');
  async function copy(url) {
    urlField.value=url;
    try {await navigator.clipboard.writeText(url);error.textContent='已复制官方地址，请在浏览器中打开。';}
    catch {urlField.focus();urlField.select();error.textContent='请按 Ctrl+C 复制地址，在浏览器中打开。';}
  }
  const links=make('div','','panel');
  resources.forEach(([name,url])=>links.append(row(name,new URL(url).hostname,action('复制地址',()=>copy(url)))));
  panels.downloads.append(make('h3','按需安装配套组件'),make('p','主程序请完整解压后打开 CourseDesk.exe。同目录的「开始使用.html」含离线指引和提示词。语音模型可在「本地模型」下载或导入。'),
    make('p','以下是官方地址。程序打不开时先检查前三项，走微信录制时再准备录音笔和虚拟声卡。安装驱动前请确认来源和权限。'),urlField,links);
  const busyHint='转写队列或模型正在使用中，请先暂停转写或等待操作结束。';
  function paint(){
    const busy=!!operation||status.busy||speech.busy;
    indicator.textContent=operation?'处理中':lastValue===false?'请重新校验':status.installed?'已安装':'待安装';
    indicator.dataset.ok=String(!!status.installed && lastValue!==false);
    model.textContent=status.installed?'已找到本地模型。可以在课程库补稿或选择录制方式。':'仅用微信可跳过。本地转写需下载或导入模型。';
    info.textContent=(status.size?'模型文件共 '+size(status.size)+'。':'')+(status.package?'离线包 '+status.package:'正在读取模型状态…');
    speed.disabled=busy;
    dual.disabled=!status.parallelAvailable;
    why.textContent=(status.parallelAvailable?'双路同时处理相邻语段，占用更多内存。':'双路需至少 4 个逻辑处理器和 8 GiB 可用内存。资源不足时自动用单路。')+
      '两种模式都保留原速，下一份 WAV 起生效。';
    download.textContent=status.installed?'检查并修复':'在线下载';
    download.disabled=offline.disabled=busy;verify.disabled=busy||!status.installed;
    stop.hidden=!operation;
    if (!operation) {
      bar.hidden=true;
      if (busy) history.textContent=busyHint;
      else if (history.textContent===busyHint) history.textContent='';
    }
  }
  async function inspect(){
    status=await speech.inspect();
    paint();
  }
  async function install(kind) {
    if (operation||speech.busy) return;
    operation=kind;history.textContent=kind==='verify'?'正在逐项核对文件…':kind==='offline'?'请选择原始 ZIP…':'正在连接模型来源…';
    bar.hidden=false;bar.removeAttribute('value');paint();
    try {
      const result=await call(kind==='verify'?'speechVerify':'speechInstall',{offline:kind==='offline'});
      if (!result) {history.textContent='未选择文件。';return;}
      lastValue=true;changed=true;
      history.textContent='所有文件校验通过。可在课程库开始本地转写。';
      if (!dialog.open) notice(history.textContent);
    } catch(e) {
      history.textContent=e.message;lastValue=false;
      if (!dialog.open) notice(e.message,true);
    } finally {
      operation='';
      await inspect();
      if (!dialog.open && changed) {changed=false;refresh?.();}
    }
  }
  function progress(data) {
    if (!operation) return;
    bar.max=data.total;bar.value=data.bytes;
    history.textContent=data.name+'　'+size(data.bytes)+' / '+size(data.total)+'　'+Math.floor(data.bytes*100/data.total)+'%';
  }
  async function open(key='start') {
    active=key;
    for (const k of Object.keys(panels)) {
      panels[k].hidden=k!==key;
      buttons[k].setAttribute('aria-pressed',String(k===key));
    }
    error.textContent='';folder.textContent=getFolder()||'请选择一个可写的本地文件夹，作为音频、原文和复习笔记的总目录。';
    select.textContent=getFolder()?'更换文件夹':'选择文件夹';
    if (!dialog.open) dialog.showModal();
    dialog.scrollTop=0;
    try {await inspect();} catch(e){error.textContent=e.message;}
  }
  dialog.onclose=()=>{if (changed) {changed=false;refresh?.();}};
  speech.listen(()=>{if (dialog.open && active==='model' && !operation) inspect().catch(()=>{});});
  get('openHub').onclick=get('settingsHub').onclick=()=>open();
  return {open,progress};
}
