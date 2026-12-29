import { mountPrompts } from './prompt-view.js?v=0.4.0.19';
import { resources, installHelp } from './prompts.js?v=0.4.0.19';

const get=id=>document.getElementById(id);
const make=(tag,text='',cls='')=>{
  const node=document.createElement(tag);node.className=cls;node.textContent=text;return node;
};
const size=bytes=>Math.ceil((bytes||0)/1048576)+' MiB';

export function setupHub({config,speech,call,notice,choose,getFolder,hasTask,refresh}) {
  const dialog=get('setupHub'),title=make('h2','下载与 AI 配置');
  title.id='hubTitle';
  const actions=make('div','','hubHeader'),close=make('button','完成','secondary');
  close.id='closeHub';close.onclick=()=>dialog.close();
  actions.append(title,close);
  const error=make('p','','hubAlert');error.setAttribute('role','status');
  const tabs=make('nav','','hubTabs'),panels={},buttons={};
  dialog.append(actions,tabs,error);
  let active='start',changed=false,operation='',status={};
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
  const result=make('div','','diagnosticBody'),summary=make('p');
  let diagnosis;
  const useReport=action('生成排障提示词',async()=>{
    if (!diagnosis) return;
    promptView.choose('diagnose','read',diagnosis);
    await open('prompts');
    get('promptText').focus({preventScroll:true});
  });
  const check=action('检查运行环境',async()=>{
    if (check.disabled) return;
    diagnosis=undefined;promptView.clearReport();
    check.disabled=true;check.textContent='正在核对…';useReport.hidden=true;
    result.hidden=false;summary.textContent='正在核对程序文件和 Windows 组件。离线整包还会校验模型 ZIP，请稍候。';
    try {
      const report=await call('checkEnvironment');
      if (!report?.Summary) throw new Error();
      diagnosis=report;
      summary.textContent=report.Summary;
      useReport.hidden=false;
    } catch {
      summary.textContent='检查未完成。请在程序目录双击「检查运行环境.cmd」，或打开「开始使用.html」查看安装问题。';
    } finally {check.textContent='重新检查';check.disabled=false;}
  });
  check.id='checkEnvironment';useReport.id='promptWithCheck';
  summary.id='environmentReport';summary.setAttribute('role','status');
  result.hidden=true;
  result.append(summary,make('p','生成的提示词只附版本、系统、组件状态、转写建议和校验统计。请核对后自行复制。'),useReport);
  const select=action('选择文件夹',async()=>{await choose();if (checkedFolder!==getFolder()) transferStatus.hidden=true;folder.textContent=getFolder()||'还没有选择本地笔记库。';changed=true;});
  const connect=action('接入与自检',()=>{dialog.close();get('mcpSetupOpen').click();});
  intro.append(
    row('1　选择你的笔记库',folder,select),
    row('2　选好转写方式',model,action('管理模型',()=>open('model'))),
    row('3　让自己的 AI 帮忙','先复制连接提示词，再按需要选择录课、补稿或复习。也可以手动操作工作台。',
      action('选提示词',()=>{promptView.choose();open('prompts');},true),connect)
  );
  const diagnosisPanel=make('div','','panel');
  diagnosisPanel.append(row('新电脑或刚刚升级','只读核对当前安装，不联网，不访问笔记或账号。',check),result);
  panels.start.append(make('h3','在这台电脑上开始使用'),diagnosisPanel,intro,
    make('p','默认使用「跟随系统」，正常联网就能开始。用自己的账号登录课程平台，打开回放或目录，点「识别课程」。在课程库核对范围后再开始整理。'),
    make('p','微信转写需微信输入法 AI 录音笔、简体中文 OCR 文字识别和 VB-CABLE。仅转写已有 WAV 或独立录制同济回放时可以跳过这三项。'),
    make('p','升级请先结束任务并退出旧版，完整解压到新目录。AI 已连接旧目录时，请按新版路径更新配置。'));
  const transferPanel=make('div','','panel'), transferStatus=make('p');
  let preparing=false,checkedFolder='';
  transferStatus.setAttribute('role','status');transferStatus.id='transferStatus';transferStatus.hidden=true;
  const counts=({added,verified,skipped})=>'新增 '+added+' 份，已核对 '+verified+' 份，跳过 '+skipped+' 项。';
  function transferProgress(data) {
    if (preparing) transferStatus.textContent='正在核对 WAV。'+counts(data);
  }
  const prepare=action('生成迁移校验',async()=>{
    if (preparing) {
      prepare.disabled=true;
      try {await call('stopLibraryTransfer');} catch(e) {prepare.disabled=false;throw e;}
      return;
    }
    const target=getFolder();
    if (!target) throw new Error('请先选择原电脑的笔记库。');
    if (speech.busy || hasTask?.() || operation) throw new Error('请先结束录制和扫描，暂停转写与模型操作。');
    if (!confirm('核对当前笔记库的录制记录和 WAV，在原目录添加迁移校验文件（.sha256）。不会复制或改写原音与笔记。文件较多时可以中途停止。继续吗？')) return;
    checkedFolder=target;
    preparing=true;prepare.textContent='停止校验';select.disabled=true;
    transferStatus.hidden=false;transferStatus.textContent='正在核对 WAV，完成后再复制笔记库。';
    try {
      const data=await call('prepareLibraryTransfer',{folder:target});
      transferStatus.textContent=data.stopped?'已停止。已生成的校验文件保留，下次可重新核对。':
        counts(data)+(data.skipped?'请先核对无法访问或已变动的文件，保留原库。':
          data.added+data.verified?'请退出工作台，再把完整笔记库复制到新电脑。':'没有找到可迁移的录制记录。散放的 WAV 不会自动关联。');
      if (!dialog.open) notice(transferStatus.textContent,!!data.skipped);
    } catch (e) {
      transferStatus.textContent=e.message;
      if (!dialog.open) notice(e.message,true);
    } finally {
      preparing=false;select.disabled=false;prepare.disabled=false;prepare.textContent='生成迁移校验';
    }
  });
  prepare.id='prepareLibraryTransfer';
  const transferHelp=action('换机指引',()=>{promptView.choose('transfer');open('prompts');});
  transferPanel.append(row('换电脑前，在原机核对录音','为已有录制记录的 WAV 生成校验文件。新电脑核对内容后可关联原音和转写断点。播放进度、登录状态和任务队列需另行处理。',prepare,transferHelp),transferStatus);
  panels.start.append(transferPanel);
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
    indicator.textContent=operation?'处理中':status.needsRepair?'需修复':status.installed?'已安装':'待安装';
    indicator.dataset.ok=String(!!status.installed && !status.needsRepair);
    model.textContent=status.needsRepair?'模型未通过校验，请检查并修复，或重新导入离线包。':
      status.installed?'已找到本地模型。可以在课程库补稿或选择录制方式。':'仅用微信可跳过。本地转写需下载或导入模型。';
    info.textContent=(status.size?'模型文件共 '+size(status.size)+'。':'')+(status.package?'离线包 '+status.package:'正在读取模型状态…');
    speed.disabled=busy;
    dual.disabled=!status.parallelAvailable;
    why.textContent=(status.parallelAvailable?'双路同时处理相邻语段，占用更多内存。':'双路需至少 4 个逻辑处理器和 8 GiB 可用内存。资源不足时自动用单路。')+
      '两种模式都保留原速，下一份 WAV 起生效。';
    download.textContent=status.installed||status.needsRepair?'检查并修复':'在线下载';
    download.disabled=offline.disabled=busy;verify.disabled=busy||(!status.installed&&!status.needsRepair);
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
      changed=true;
      history.textContent='所有文件校验通过。可在课程库开始本地转写。';
      if (!dialog.open) notice(history.textContent);
    } catch(e) {
      history.textContent=e.message;changed=true;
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
    if (!preparing && checkedFolder!==getFolder()) transferStatus.hidden=true;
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
  dialog.onclose=()=>{promptView.resetPrivateFields();if (changed) {changed=false;refresh?.();}};
  speech.listen(()=>{if (dialog.open && active==='model' && !operation) inspect().catch(()=>{});});
  get('openHub').onclick=get('settingsHub').onclick=()=>open();
  return {open,progress,transferProgress};
}
