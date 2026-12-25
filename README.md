# Philia-Impl-ICQQ

[Philia](https://github.com/TRSSo/Philia) 的 [ICQQ](https://github.com/icqqjs/icqq) 协议实现端插件，原生支持 **Universal Config Schema (`JSON Schema Draft 2020-12 + x-philia`)** 动态表单与 **Notice v2** 富交互登录流程。

## 功能特性

- **声明式单源配置 (`getConfigSchema`)**：统一驱动 Philia TUI 创建向导、设置菜单与 `Philia-WebUI` 动态配置表单，支持密码脱敏存储、QSign 签名服务地址、设备类型选择与可选滑块辅助服务配置。
- **Notice v2 全流程交互登录**：
  - **二维码扫码登录 (`kind: "qr"`)**：密码留空时自动进入扫码模式，在 WebUI 网页直接渲染腾讯原始 PNG 二维码并实时同步“已扫码待确认 / 过期重刷”状态。
  - **滑动验证码 (`kind: "captcha"`)**：支持浏览器打开验证链接手动粘贴 `ticket`（校验失败保留通知重试），同时兼容传统 WebSocket / HTTP 滑动验证代理。
  - **设备锁与短信验证码 (`kind: "select"` -> `kind: "text"`)**：支持一键下发密保手机短信验证码（数字格式校验与失败重试）或网页扫码解锁。
  - **自动生命周期清理**：账号成功上线（`system.online`）或实例停止（`stop()`）时自动终止后台轮询并关闭所有残留登录通知。

## 安装方式

在 Philia 工作区根目录执行（或在 `Philia-WebUI` 插件市场一键安装）：

```bash
git clone -b lib https://github.com/TRSSo/Philia-Impl-ICQQ.git plugin/Philia-Impl-ICQQ
pnpm install
```

随后可通过 `node .`（TUI）或 `node . webui`（Web 控制台）新建并启动 `Philia-Impl-ICQQ` 实例。
