# 课程音频转送

Windows 上的 Chrome / Edge 扩展，可以把单个课程标签页的音频分别送到耳机和虚拟声卡，供微信输入法 AI 录音笔转写。听课音量可以单独调节。

**[下载 Windows 完整包](https://github.com/JUSTIN22789/wechat-course-audio/releases/latest)** · [个人非商业使用许可](LICENSE) · [反馈问题](https://github.com/JUSTIN22789/wechat-course-audio/issues)

个人独立开发项目，与腾讯、微信、同济大学及 VB-Audio 无官方隶属或合作关系。

<img src="tests/previews/course-library.png" width="360" alt="模拟课次的选课面板">

## 可以做什么

- 在同济看课网站登录后，读取已打开网页中可识别的课表、最近学习和课程目录。支持搜索、收藏和粘贴回放地址。
- 支持 YouTube 视频和分享链接。可单独收藏某个起播时间。
- 选择「播放并录音」，在当前普通网页标签中打开课次，等待播放器就绪，尝试启动微信输入法 AI 录音笔。确认微信使用虚拟输入后恢复播放。
- 也可在其他普通网页用「开始转送」手动选择音源。暂停转送时仍可继续听课。

## 安装

1. 在 Windows x64 上安装 [VB-CABLE](https://vb-audio.com/Cable/) 并按驱动提示重启。使用自动录音还需要 [微信输入法](https://z.weixin.qq.com/)，先确认 AI 录音笔能够正常工作。
2. 下载发布页中以 `-windows.zip` 结尾的完整包并解压到固定文件夹。打开 `edge://extensions/` 或 `chrome://extensions/`，开启开发人员模式，加载解压后的 `dist` 文件夹。纯扩展版 ZIP 解压后直接加载根目录。
3. 在「设备设置」里授权列出设备，选择耳机或扬声器作为听课设备。转送设备优先选 `CABLE In 16ch`，只有标准端点时选 `CABLE Input`。确认微信的录音来源是 `CABLE Output`。
4. 需要自动启动微信时，将 Windows 默认录音设备和默认通信录音设备设为未静音的 `CABLE Output`，默认播放仍用耳机。双击完整包中的 `native/安装录音助手.cmd`，再到「设备设置」点「检查录音助手」。如果加载的目录不同，请使用设置页给出的带扩展 ID 的命令。

本机助手在安装时从源码编译，要求 .NET Framework 4.8、Windows 10 或 11 SDK 和 Windows 简体中文文字识别组件。助手仅在当前用户下注册，允许所选扩展 ID 调用。没有这些组件时仍可手动转送。卸载助手可运行 `powershell.exe -NoProfile -File .\native\uninstall.ps1`。

## 使用边界

- 只处理本人有权播放并获准录制、转写的内容。请遵守课程、平台和相关服务的规定。不要在公开反馈中上传课程资料、真实录音、个人课表、登录链接或凭据。
- 本版本需要用户自行登录学校网站。课表展示范围受已加载页面限制。网页布局、登录跳转、广告、自动播放策略和微信版本都可能影响自动启动。若遇到问题，可以手动开始转送和录音。
- 助手使用本机文字识别定位微信录音笔的开始按钮，检查 Windows 录音会话。当前适配的是微信输入法 3.0.3.11 的中文界面。微信的转写和笔记由其自身服务处理。插件电平仅代表音频通道状态。
- **v0.2.0 需要在微信中手动结束录音。** 结束转送不会关闭微信录音。使用实体麦克风前请恢复原来的系统输入设备。

## 权限和数据

| 权限 | 用途 |
| --- | --- |
| activeTab、tabCapture、offscreen | 在用户操作后捕获所选标签页音频，弹窗关闭后继续处理 |
| scripting、同济与 YouTube 站点访问 | 识别课程和控制播放器 |
| storage | 在当前浏览器中保存设备、音量和收藏 |
| nativeMessaging | 调用当前用户安装的微信录音助手 |

## 开发验证

使用 Node.js 22 或更新版本、Windows PowerShell 及本机 Chrome / Edge。下列浏览器测试采用临时配置、静音样本和模拟录音助手。

```powershell
npm ci
npm run check
npm run test:unit
$env:WECHAT_SMOKE_COURSES_ONLY = '1'
node tests/extension-smoke.mjs
npm run package
```

未设置静音测试变量时，完整浏览器测试还会向真实音频输出设备发送测试信号。运行前请结束其他录音。可选的 Windows 音频回环测量需要 Python 和 NumPy。

## 版权

Copyright © 2026 [JUSTIN22789](https://github.com/JUSTIN22789)。本项目公开源码，采用自定义的[个人非商业使用许可](LICENSE)。允许个人学习、在本人设备上安装、自用及本地修改。未经书面许可，不得商用、修改后发布或再分发。分享时请发送官方仓库或发布页链接。GitHub 平台条款及法律保留的权利不受影响。
