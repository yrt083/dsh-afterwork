# dsh-afterwork（下班助手）

[![npm version](https://img.shields.io/npm/v/dsh-afterwork?logo=npm)](https://www.npmjs.com/package/dsh-afterwork)

[English](README.en.md) | 中文

> 任务跑完，安心下班 —— DeepSeek Harness 电源收尾插件（零依赖，Windows，适配 DSH `0.4.x` 桌面版与 Web 版）。

跑长任务（批量迁移、代码生成、自动化测试、过夜任务）时，在左侧栏「工作区」上方、「更多」选项之前的 **「下班助手」** 入口点击展开下拉菜单，选好收尾动作；全部任务完成后自动倒计时执行，期间可随时一键取消。

## 功能亮点

- **原生侧边栏入口 + 下拉菜单**：位于左侧栏工作区上方、「更多」正上方，自动适配展开/折叠窄轨以及浅色/深色/自定义主题
- **六种完成动作可选**：
  - **完成后关机**（`shutdown /s /t ...`）
  - **完成后重启**（`shutdown /r /t ...`）
  - **完成后睡眠**（倒计时结束后通过 `SetSuspendState(Suspend)` 进入低功耗睡眠）
  - **完成后休眠**（倒计时结束后 `shutdown /h`）
  - **完成后锁屏**（倒计时结束后通过 PowerShell 调用 Win32 `LockWorkStation()` 并校验返回值）
  - **完成后息屏**（倒计时结束后通过 PowerShell 调用 Win32 `SendMessageTimeout(SC_MONITORPOWER=2)` 关闭显示器，电脑继续运行）
  - **关闭自动操作**
- **「仅全部成功时执行」实时开关**：下拉菜单内一键切换；开启时若本批次有 root 会话出错则跳过执行并提示，模式保持武装
- **可取消倒计时与异常保护**：
  - 全部活跃会话（含子代理与 `inbox` 排队轮次）空闲后进入倒计时，右下角通知卡片与菜单内均实时显示剩余秒数与取消按钮
  - 倒计时期间有新任务开始 → 自动撤消本次倒计时，模式保持开启；短任务快速结束也会准确重新触发
  - 点「取消」= 撤消本次倒计时 + 关闭模式；若系统命令或网络取消失败，会明确报错并保留重试按钮
- **完整适配 DSH `0.4.x` 桌面版与 Web 版**：
  - 通过 `webserver/index-inject`（支持桌面端 `dsh-app://app` 与新版 Web）+ `webServer.tapIndex`（旧版 Web 兜底）注入前端脚本
  - 使用 `agents.list()` + `subagents.rootOf()` 精准判定多会话与子代理状态（兼容旧版 `agents.roots()`）
- **内置版本更新**：已发布至 npm（[`dsh-afterwork`](https://www.npmjs.com/package/dsh-afterwork)），安装后可在 DSH 侧边栏「插件」管理页直接检查更新

## 安装

### 方式一：从 npm 一键安装（推荐，支持 DSH 内置插件更新）

在 DSH 侧边栏「插件 → 添加插件」中直接输入包名 `dsh-afterwork` 安装，或在终端执行：

桌面版（`desktop` profile）：

```sh
dsh plugin --profile desktop add dsh-afterwork
```

Web 版（`web` profile）：

```sh
dsh plugin --profile web add dsh-afterwork
```

> 在 DSH Desktop 内置终端中可直接运行 `dsh plugin add dsh-afterwork`（如未配置默认 profile，请显式指定 `--profile desktop` 或 `--profile web`）。

在支持客户端热加载的 DSH 中，启用后左侧栏「更多」上方会自动出现 **「下班助手」** 入口。

### 方式二：本地源码安装（开发/调试）

```sh
git clone https://github.com/yrt083/dsh-afterwork.git
dsh plugin --profile desktop add ./dsh-afterwork
```

### 更新

- **已通过 npm 安装**：打开 DSH 侧边栏「插件」→ 点击 `dsh-afterwork` → 在「版本」区块检查并一键更新到最新版本。
- 支持客户端热加载的 DSH 会自动替换已打开窗口里的菜单，无需重启。更新会重置自动操作，更新后请重新选择模式。
- **此前通过本地路径或 GitHub 安装**：先在插件管理中卸载旧版（或执行 `dsh plugin --profile desktop remove dsh-afterwork`，Web 版为 `dsh plugin --profile web remove dsh-afterwork`），再按方式一从 npm 重新安装即可启用内置版本更新。

### 卸载

桌面版（`desktop` profile）：

```sh
dsh plugin --profile desktop remove dsh-afterwork
```

Web 版（`web` profile）：

```sh
dsh plugin --profile web remove dsh-afterwork
```

也可以直接在 DSH 侧边栏「插件」管理页中禁用或卸载本插件。

## 使用方法

1. 在左侧栏点击 **「下班助手」**（位于「自动化任务」下方、「更多」上方）展开下拉菜单
2. 选择收尾方式：**完成后关机 / 完成后重启 / 完成后睡眠 / 完成后休眠 / 完成后锁屏 / 完成后息屏**，并按需开启或关闭「仅全部成功时执行」
3. 正常跑任务；侧边栏入口会显示当前已武装的模式与状态圆点
4. 全部会话空闲（且无排队消息）→ 弹出倒计时通知；倒计时内点「取消」即可终止并关闭模式，不点则到点执行

## 配置

编辑 profile 的 `cordis.patch.yml`（或 设置 > 插件配置）：

```yaml
- id: dsh-afterwork
  config:
    countdownSec: 30      # 倒计时秒数（10–600，默认 30）
    marginSec: 5          # 系统 shutdown /t 额外余量（0–60，默认 5）
    onlyOnSuccess: false  # 仅成功时执行（默认 false；true = 有会话出错时跳过）
    # trustedOrigins:     # 可选：通过非回环反向代理访问 Web UI 时显式放行的 Origin
    #   - https://dsh.example.com
```

## 行为细节

| 项 | 说明 |
|---|---|
| 触发时机 | 模式开启后，经历活跃批次且全部会话（含子代理与 inbox 排队轮次）回到空闲 |
| 成功判定 | 本批次无 root 会话 `agent/error`（仅 `onlyOnSuccess: true` 时），切换模式不丢失同批次错误 |
| 倒计时 | `countdownSec` 秒，右下角通知卡片与菜单内实时显示，可随时取消 |
| 关机 / 重启 | 倒计时开始时串行下发 `shutdown /s /t` 或 `/r /t`，取消时等待确认后执行 `shutdown /a` |
| 睡眠 / 休眠 / 锁屏 / 息屏 | 倒计时结束时执行睡眠（`SetSuspendState(Suspend)`）、`shutdown /h`、`LockWorkStation()` 或 `SendMessageTimeout(SC_MONITORPOWER=2)`（关闭显示器，电脑继续运行；校验 Win32 返回值）；下发前随时可取消，命令成功退出约 5 秒后自动重置为关闭 |
| 取消方式 | 点击取消按钮（退出模式）/ 倒计时内有新任务开始（保持模式） |

## 运行日志

`$DSH_HOME/dsh-afterwork.log`（记录挂载、模式切换、触发、取消与异常信息）。

## 开发与测试

```sh
npm test
```

内置零依赖自动化测试，覆盖 DSH `0.4.x` 注入契约、异步调度/取消竞态、失败退出码恢复、卸载安全保护、并发打断与 mock DOM 侧边栏挂载及键盘无障碍测试。

## 已知限制

- **仅支持 Windows**：依赖 Windows 系统电源命令；其他平台插件保持惰性并记录日志
- 模式状态保存在内存中：DSH 重启后默认关闭，需重新在侧边栏菜单开启
- 如果旧版 DSH 不支持客户端热加载，安装或更新后请刷新页面或重启桌面端。

## 致谢与参考

- 初始原型基于 [virggle/dsh-shutdown-after-task](https://github.com/virggle/dsh-shutdown-after-task)（MIT）演进而来
- 事件挂接参考 [yang040709/dsh-win-toast-notify](https://github.com/yang040709/dsh-win-toast-notify)（MIT）
- 插件结构参考 [keyiadiannao/dsh-power-button](https://github.com/keyiadiannao/dsh-power-button)（MIT）

## License

[MIT](LICENSE)
