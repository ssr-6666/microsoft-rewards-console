# Microsoft Rewards 多账号中文控制台 & 开机防误触护栏

[![node](https://img.shields.io/badge/Node.js-24%2B-339933.svg)](https://nodejs.org/)
[![platform](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6.svg)](#快速开始)
[![license](https://img.shields.io/badge/License-GPL--3.0-blue.svg)](./LICENSE)

基于开源项目 [TheNetsky/Microsoft-Rewards-Script](https://github.com/TheNetsky/Microsoft-Rewards-Script) 与国内本地化分支 [huaisha1224/Microsoft-Rewards](https://github.com/huaisha1224/Microsoft-Rewards) 深度定制的 Windows 本地桌面解决方案，主打 **免 Python、免存明文密码、多账号管理、出口 IP 防误触护栏与仅插电开机静默自动运行**。

---

## ✨ 新增核心特性

### 1. 零 Python 依赖的中文桌面控制台
- 基于 Node.js 原生内置模块 + Microsoft Edge 独立应用窗口（`--app` 模式），仅监听 `127.0.0.1:3010`，不暴露局域网。
- **多账号免密管理**：支持多账号新增（自动分配槽位）、编辑、删除（弹窗可选是否同步清除 `sessions.db`）与重复邮箱拦截；**不保存明文微软密码**，通过内置「一键弹窗手动登录」持久化桌面/移动 Cookie 与浏览器指纹。
- **拖拽调整槽位顺序**：账号列表支持按住 `⋮⋮` 上下拖动，实时原子重排 `.env` 槽位编号（`#1 → #2 → …`），会话与今日进度按邮箱自动跟随不丢失。
- **细粒度运行监控**：支持选择「全部账号 / 仅运行单个指定账号」，展示按账号拆分的实时积分、余额与今日完成明细，支持单号重置今日标记与彩色 SSE 实时日志。

### 2. 防误触开机护栏（`scripts/guard/daily-guard.js`）
- **按账号独立出口 IP 与代理校验**：每个账号按自身 `GEO_LOCALE`（设为 `auto` 时回退全局默认国家码）与独立代理分别检测出口 IP 归属国，防止开/关代理导致误踩微软跨区风控。
- **部分异常自动跳过**：多账号运行时，若个别账号缺失会话或出口地区不符，护栏会自动跳过异常账号并发送 Windows 气泡提醒，其余正常账号照常执行。
- **按账号当日防重跑**：在 `logs/daily-status.json` 按账号记录今日完成状态，重启电脑秒级跳过已完成账号，仅补跑未完成账号。
- **与控制台双向互斥同步**：开机任务后台运行时打开控制台可实时查看增量日志与积分、支持一键停止外部进程树，并双向阻止重复启动或并发操作 `sessions.db`。

### 3. Windows 开机自启与无黑框原生启动器
- **仅接通交流电源时运行**：一键注册 Windows 用户级登录计划任务（无需管理员权限），默认登录后延迟 3 分钟无黑框静默执行；笔记本用电池时不启动，拔电自动停止，跑完自动释放全部进程（平时零内存常驻）。
- **原生 C# 启动器**：附带 `scripts/launcher/MicrosoftRewardsLauncher.cs` 与一键编译脚本，使用 Windows 自带 `csc.exe` 1 秒即可生成无黑框、带自定义图标的 `MicrosoftRewards助手.exe`（自动绕过系统代理探活本机端口）。

---

## 🚀 快速开始（Windows 10/11）

### 前置要求
- **Node.js 24+**（运行 `node -v` 确认）
- **Microsoft Edge**（Windows 系统自带，用于承载控制台独立窗口）

### 安装与构建

```powershell
# 1. 安装依赖
npm install

# 2. 编译 TypeScript 后端
npm run build

# 3. 安装内置 Patchright 反检测 Chromium 浏览器内核
npm run install:browser

# 4.（可选）1 秒编译原生无黑框桌面启动器 MicrosoftRewards助手.exe
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launcher/build-launcher.ps1

# 5.（可选）在桌面创建快捷方式
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/launcher/create-desktop-shortcut.ps1
```

### 首次使用 3 步启用
1. **打开中文控制台**：双击编译生成的 `MicrosoftRewards助手.exe`（或直接双击 `start-console.bat`）。首次启动会自动从 `config.example.json` 与 `guard-config.example.json` 生成本地配置文件。
2. **添加免密账号并建立本地会话**：
   - 切到 **「免密账号与会话」**，填写微软邮箱、区域（国区直连选 `CN / zh-CN`）并保存；
   - 点击 **「🔑 登录」**，在弹出的浏览器里手动完成微软登录与双重验证，在 Rewards 页面稳定停留 5 秒后自动保存本地会话并关闭。
3. **试跑与开启开机自启**：
   - 切回 **「运行与监控」**，确认出口 IP 匹配后点击 **「▶ 校验护栏并运行」** 试跑一次；
   - 确认正常后，在 **「开机护栏与定时任务」** 点击 **「安装 / 更新开机定时任务」**（或双击 `install-autostart.bat`）。

---

## 📁 目录与隐私隔离说明

为防止敏感信息误提交，以下文件均已列入 `.gitignore`，仅保存在你的本地电脑：
- `.env` / `.env.*`：账号邮箱与代理配置（本控制台默认免密不写密码）
- `sessions/`：`sessions.db`（微软账号 Cookie 与持久化浏览器指纹）
- `logs/` / `diagnostics/`：运行日志、公网 IP 记录、按账号当日进度 `daily-status.json` 与排错截图
- `config.json` / `guard-config.json`：本地运行时配置（仓库仅保留脱敏后的 `*.example.json` 模板）

---

## ⚠️ 免责声明与风控提示

- 本项目为非官方开源学习与技术交流工具，与 Microsoft Corporation 无任何隶属、授权或背书关系。
- 使用自动化工具获取 Microsoft Rewards 积分可能违反 Microsoft 服务协议，存在触发搜索冷却、兑换受限、积分清零甚至账号封禁的风险；**请自行评估风险，切勿使用主力账号频繁跨区/切换代理**。
- 同宽带 IP 运行多账号建议保持顺序执行（`clusters: 1`）并设置 `5~12 分钟` 以上账号间隔，兑换礼品卡时避免多号共用同一验证手机号。

---

## 📄 开源许可与致谢

- 上游核心项目：[TheNetsky/Microsoft-Rewards-Script](https://github.com/TheNetsky/Microsoft-Rewards-Script)（GPL-3.0）
- 国内本地化分支：[huaisha1224/Microsoft-Rewards](https://github.com/huaisha1224/Microsoft-Rewards)（GPL-3.0）
- 本衍生仓库同样遵循 **GPL-3.0** 协议开源，完整条款见 [LICENSE](./LICENSE)。
