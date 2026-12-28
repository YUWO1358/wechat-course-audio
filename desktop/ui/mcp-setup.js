// Only the workbench sees its own absolute path. These snippets are for
// local client settings, never for a tool response or a remote course page.
export function clientConfig(command, control, format) {
  const args = [control ? '--mcp-control' : '--mcp'];
  const name = 'course_desk';
  if (format === 'powershell') {
    // PowerShell also recognizes typographic single quotes as delimiters.
    const path = command.replace(/['\u2018-\u201b]/g, '$&$&');
    return "codex mcp add " + name + " -- '" + path + "' " + args[0];
  }
  if (format === 'toml') return [
    '[mcp_servers.' + name + ']',
    'command = ' + JSON.stringify(command),
    'args = ' + JSON.stringify(args)
  ].join('\n');
  if (format === 'json') return JSON.stringify({ mcpServers: { [name]: { command, args } } }, null, 2);
  return command;
}

const help = {
  powershell: '首次接入时在 PowerShell 运行下方命令。已有 course_desk 或找不到 codex 命令时，改选 config.toml。',
  toml: '在 Codex 的 config.toml 中添加下方配置。已有 [mcp_servers.course_desk] 时只替换 command 和 args，保留其余设置。',
  json: '适用于使用 mcpServers 的客户端。已有其他服务时，只将 course_desk 这一项合入 mcpServers。',
  manual: '选择本机标准输入输出（stdio），名称填 course_desk。下方路径填入命令栏，另填一个启动参数。'
};

export function installMcpSetup(command, call) {
  const get = id => document.getElementById(id);
  const dialog = get('mcpSetup'), format = get('mcpFormat'), mode = get('mcpMode');
  const config = get('mcpConfig'), copy = get('mcpCopy'), test = get('mcpTest'), result = get('mcpResult');
  const control = () => mode.value === 'control';
  const render = () => {
    const manual = format.value === 'manual';
    config.value = command ? clientConfig(command, control(), format.value) : '';
    config.rows = format.value === 'json' ? 9 : 3;
    get('mcpHelp').textContent = help[format.value];
    get('mcpArgument').hidden = !manual;
    get('mcpArgument').textContent = '启动参数　' + (control() ? '--mcp-control' : '--mcp');
    get('mcpPermission').textContent = !control() ? '只查询课程、进度和文件信息，不能开始或停止录音。'
      : get('allowControl').checked ? '允许可信的本机客户端选课、开始录音和结束保存。微信录音会临时切换系统音频设备。'
      : '当前工作台未启用控制。请在设置中开启「本机 MCP 控制」，再让客户端接管录课。';
    get('mcpTry').value = control()
      ? '用 course_desk 检查工作台连接，必要时打开工作台。列出未完成的课次，先不要录音。'
      : '用 course_desk 查询最近一次录音的进度和已保存的摘要数。';
    copy.textContent = manual ? '复制路径' : format.value === 'powershell' ? '复制命令' : '复制配置';
    copy.disabled = !command;
    result.textContent = command ? '' : '未取得程序路径，请重新打开完整的桌面版。';
    result.removeAttribute('data-state');
  };
  get('mcpSetupOpen').onclick = () => {
    mode.value = 'control';
    render();
    dialog.showModal();
  };
  get('mcpClose').onclick = () => dialog.close();
  mode.onchange = format.onchange = render;
  async function copyField(field, message) {
    try {
      await navigator.clipboard.writeText(field.value);
      result.textContent = message;
      result.dataset.state = 'success';
    } catch {
      field.focus();
      field.select();
      result.textContent = '已选中内容，请按 Ctrl+C 复制。';
      result.removeAttribute('data-state');
    }
  }
  copy.onclick = () => copyField(config, '已复制。配置完成后请重新连接客户端。');
  get('mcpCopyTry').onclick = () => copyField(get('mcpTry'), '已复制，可在客户端新会话中试用。');
  test.onclick = async () => {
    test.disabled = mode.disabled = format.disabled = true;
    result.removeAttribute('data-state');
    result.textContent = '正在检查本机 MCP 握手、工具列表和调用回执…';
    try {
      const check = await call('testMcpConnection', { control: control() });
      if (check?.control !== control() || !Number.isInteger(check.toolCount)) throw new Error();
      result.textContent = '本机服务通过自检 · v' + check.version + ' · ' + check.toolCount + ' 个工具。请在客户端试用以确认接入。';
      result.dataset.state = 'success';
    } catch {
      result.textContent = '本机服务自检未通过。请检查是否完整解压、程序是否可运行。';
      result.dataset.state = 'error';
    } finally {
      test.disabled = mode.disabled = format.disabled = false;
    }
  };
}
