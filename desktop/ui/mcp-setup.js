// Only the workbench sees its own absolute path. These snippets are for
// local client settings, never for a tool response or a remote course page.
import { configText } from './prompts.js?v=0.4.0.19';

export function clientConfig(command, control, format) {
  const args = [control ? '--mcp-control' : '--mcp'];
  const name = 'course_desk';
  if (format === 'powershell') {
    // PowerShell also recognizes typographic single quotes as delimiters.
    const path = command.replace(/['\u2018-\u201b]/g, '$&$&');
    return "codex mcp add " + name + " -- '" + path + "' " + args[0];
  }
  if (format === 'toml') return configText('codex',command,control);
  if (format === 'json') return configText('claude',command,control);
  if (format === 'vscode'||format === 'copilot') return configText(format,command,control);
  return command;
}

const help = {
  powershell: '首次接入时在 PowerShell 运行下方命令。已有 course_desk 或找不到 codex 命令时，改选 config.toml。',
  toml: '在 Codex 的 config.toml 中添加下方配置。已有 [mcp_servers.course_desk] 时只替换 command 和 args，保留其余设置。',
  json: '适用于使用 mcpServers 的客户端。已有其他服务时，只将 course_desk 这一项合入 mcpServers。',
  copilot: '适用于本机 VS Code 的 Copilot 配置。选择用户 mcp-config.json 或工作区根目录 .mcp.json，将此服务合入 mcpServers，不覆盖其他项。',
  vscode: '仅维护已有的 VS Code Local 配置。将 course_desk 合入 mcp.json 中的 servers。新版 Copilot 请选上一项。',
  manual: '选择本机标准输入输出（stdio），名称填 course_desk。下方路径填入命令栏，另填一个启动参数。'
};

export function installMcpSetup(command, call) {
  const get = id => document.getElementById(id);
  const dialog = get('mcpSetup'), format = get('mcpFormat'), mode = get('mcpMode');
  const config = get('mcpConfig'), copy = get('mcpCopy'), test = get('mcpTest'), result = get('mcpResult');
  const control = () => mode.value === 'control';
  let revision=0;
  const render = () => {
    revision++;
    const manual = format.value === 'manual';
    config.value = command ? clientConfig(command, control(), format.value) : '';
    config.rows = ['json','vscode','copilot'].includes(format.value) ? 9 : 3;
    get('mcpHelp').textContent = help[format.value];
    get('mcpArgument').hidden = !manual;
    get('mcpArgument').textContent = '启动参数　' + (control() ? '--mcp-control' : '--mcp');
    get('mcpPermission').textContent = !control() ? '只查询课程、进度和文件信息，不能开始或停止录音。'
      : get('allowControl').checked ? '允许可信的本机客户端选课、开始录音和结束保存。微信录音会临时切换系统音频设备。'
      : '当前工作台未启用控制。请在设置中开启「本机 MCP 控制」，再让客户端接管录课。';
    get('mcpTry').value = control()
      ? '先调 course_desk 的 mcp_status 检查版本与 control 模式，再查 desk_status。只报告连接和授权状态，不启动录音或转写。'
      : '先调 course_desk 的 mcp_status，确认版本和 read_only 模式。只报告连接是否正常，不读取课名或文件。';
    copy.textContent = manual ? '复制路径' : format.value === 'powershell' ? '复制命令' : '复制配置';
    copy.disabled = !command;
    result.textContent = command ? '' : '未取得程序路径，请重新打开完整的桌面版。';
    result.removeAttribute('data-state');
  };
  get('mcpSetupOpen').onclick = () => {
    mode.value = 'read';
    render();
    dialog.showModal();
  };
  get('mcpClose').onclick = () => dialog.close();
  mode.onchange = format.onchange = render;
  async function copyField(field, message) {
    const current=revision;
    if (!field.value) return;
    try {
      await navigator.clipboard.writeText(field.value);
      if (current!==revision || !dialog.open) return;
      result.textContent = message;
      result.dataset.state = 'success';
    } catch {
      if (current!==revision || !dialog.open) return;
      field.focus();
      field.select();
      result.textContent = '已选中内容，请按 Ctrl+C 复制。';
      result.removeAttribute('data-state');
    }
  }
  copy.onclick = () => copyField(config, '已复制。配置完成后请重新连接客户端。');
  get('mcpCopyTry').onclick = () => copyField(get('mcpTry'), '已复制，可在客户端新会话中试用。');
  test.onclick = async () => {
    const current=revision;
    test.disabled = mode.disabled = format.disabled = true;
    result.removeAttribute('data-state');
    result.textContent = '正在检查本机 MCP 握手、工具列表和调用回执…';
    try {
      const check = await call('testMcpConnection', { control: control() });
      if (current!==revision || !dialog.open) return;
      if (check?.control !== control() || !Number.isInteger(check.toolCount)) throw new Error();
      result.textContent = '本机服务通过自检 · v' + check.version + ' · ' + check.toolCount + ' 个工具。请在客户端试用以确认接入。';
      result.dataset.state = 'success';
    } catch {
      if (current!==revision || !dialog.open) return;
      result.textContent = '本机服务自检未通过。请检查是否完整解压、程序是否可运行。';
      result.dataset.state = 'error';
    } finally {
      test.disabled = mode.disabled = format.disabled = false;
    }
  };
}
