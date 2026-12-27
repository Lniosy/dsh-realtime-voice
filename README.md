# dsh-realtime-voice

中文 | [English](README.en.md)

用语音操控浏览器和桌面应用的 DeepSeek Harness（DSH）插件。麦克风保持开启，每次停顿结束一句话，随即执行这句话。

它是近实时的，不是全双工：按停顿切分语音，每一段整段识别，再由一个快速语言模型逐步决定操作。插件不会用语音回复。

为了缩短开口到动手的时间：默认停顿从 800 ms 降到 500 ms；停顿满 250 ms 时会先把当前句子送去识别，句子真正结束时只提交这次结果。桌面指令在本地助手可用时，会先尝试直接打开应用，或只做一步观察和一次模型调用。模型调用会选用该模型支持的最低推理强度，且不改你在 DSH 里的会话或全局模型设置。

## 环境要求

- DSH `>=0.3.0-rc.5 <0.5.0-0`。
- Node `^24.22.3` 或 `>=26.13.1`（DSH 本身的要求）。
- 带 Web UI 的 DSH profile，面板和麦克风都在其中。
- 面板和浏览器操控需要 Chrome 或 Edge。
- 桌面操控和 [ego lite](https://github.com/citrolabs/ego-lite) 需要 macOS 或 Windows。Windows 未经验证。
- 在 DSH 中选好默认模型，或在插件配置中设置 `model.provider` 和 `model.model`。

## 警告：默认是完全访问

默认 `access: full` 下，任何操作都不需要确认。听错的一句话，或页面、应用中的文字，都可能导致不可撤销的操作，例如发送、删除或付款。如需事先询问，请在面板的“权限”中选择“敏感操作先确认”，或设置 `access: ask`。停止方法：点击“急停”，或单独说出“停”或 "stop"。已经执行的操作不会撤销。

## 安装

从本地源码目录安装：

```sh
pnpm install   # 同时构建 lib/
dsh plugin --profile <name> add /path/to/dsh-realtime-voice
```

从 tarball 安装：

```sh
pnpm install
pnpm pack      # 生成 dsh-realtime-voice-0.1.0.tgz
dsh plugin --profile <name> add /path/to/dsh-realtime-voice-0.1.0.tgz
```

`dsh plugin` 为不存在的名称创建的 profile 不带 Web UI。请使用已有的 Web profile（如 `web`），或先用 `dsh --profile <name> --from-default-profile web` 创建一个。

检查插件是否已挂载，输出中应包含 `realtime-voice` 条目：

```sh
dsh --profile <name> --dump-config
```

## 首次使用

1. 用 `dsh --profile <name>` 启动 DSH，通过 localhost 或 HTTPS 打开 Web UI。
2. 在侧边栏打开“实时语音”。
3. 需要桌面操控时，先打开一个 DSH 会话。
4. 点击“开启麦克风”并授权，说出要做的事，然后停顿。

也可以在面板中直接输入指令。滑块用于设置停顿多久算一句。切换到其他视图时，悬浮控件会显示状态和“急停”按钮。

## 语音识别

默认 `asr.provider: auto`：

- 如果挂载了 DSH 语音输入服务，就使用它。该服务由组合包 `@deepseek-ai/dsh-experimental-voice-input-bundle` 提供；在 Web UI 的“插件”中启用，版本需与你的 DSH 匹配。
- 否则插件使用环境变量 `DEEPSEEK_API_KEY` 中的密钥直接调用 DeepSeek ASR API。

插件不会静默退回模拟识别，也不会从宿主服务退回云端：宿主服务已挂载但尚未就绪时会直接报错。

宿主服务有自己的设置。组合包的“自动”模式下，已登录 DeepSeek 或配置了 API key 时使用 DeepSeek 云端识别，否则使用本地 SenseVoice。如需让音频不离开本机，请在组合包设置中选择本地识别器。

`dsh` 启动器从以下位置读取 `DEEPSEEK_API_KEY`：你的 shell、启动目录下的 `.env`、`$DSH_HOME/.env`（通常是 `~/.dsh/.env`）。从访达启动的桌面应用看不到 shell 中设置的变量。

默认开启 `asr.speculative`。停顿到 250 ms 时面板会提前上传当前句子并开始识别；若随后继续说话，这次结果作废，但识别请求不会被中途取消。云端识别按音频时长计费，一次作废的提前识别会让同一句话被计费两次。若要避免这笔额外费用，将 `asr.speculative` 设为 `false`。

## 控制目标

| 面板选项 | 控制对象 |
| --- | --- |
| 自动 | Chrome 或 Edge（都找不到时用 ego lite），可用时加上桌面应用 |
| 通用浏览器 | 一个 Chrome、Edge 或 Chromium 窗口 |
| ego 浏览器 | ego lite，使用插件创建的任务空间。你接管该空间后指令即停止 |
| 桌面应用 | 通过 DSH Computer Use（`cua_run_code`）操控应用 |

### 权限

`access` 设置（即面板中的“权限”选项）有两个值。切换后从下一条指令起生效。

- `full`（“完全访问，不询问”），默认值。浏览器和桌面操作立即执行，包括发送、删除、提交和付款。DSH 按应用征求的 Computer Use 授权会自动同意，仅限该会话。桌面这一轮可以使用该会话拥有的所有工具，只受该会话自身的 DSH 权限限制。`realtime_voice_run` 发起的浏览器指令同样适用。
- `ask`（“敏感操作先确认”）。按 `confirm.*` 规则执行，见[确认规则](#确认规则)。

### 桌面应用

桌面指令会作为普通消息发给一个 DSH 会话：面板中选定的会话，或最新的会话。指令会出现在该对话中，由该会话的模型执行，因此比浏览器操控慢。急停或新指令会取消这一轮。该会话必须空闲且启用了 Computer Use。macOS 需要“辅助功能”和“屏幕录制”权限。

当本地快速桌面助手可用，且目标为“自动”或“桌面应用”时，面板指令会先走快速路径：整句若是打开或切换到某个已安装应用，则直接打开，不调用模型；否则观察当前窗口，做一次短模型调用并执行一步。多步任务、搜索或导航会交回原来的桌面或浏览器路径。给某人发消息、说话、转发，以及付款和转账，会跳过快速路径，以便慢路径核对收款人或收件人。`access: ask` 时快速路径只允许直接打开应用。

快速操作需要在“系统设置 → 隐私与安全性”中，为包含本插件的宿主应用（通常是 DeepSeek Harness）打开“辅助功能”和“屏幕录制”。面板在缺少这些权限时会显示说明和“开启快速操作”按钮；只有这个按钮会弹出系统授权。没有权限时，语音和原来的桌面、浏览器路径仍按原样工作。

模型依据窗口截图和带位置的控件列表进行操作，由它的程序导入一个辅助模块（`lib/ui.js`）实现。因此，对于无障碍树信息不全的应用，会话所用模型需要支持图像输入。

`registerTools` 开启时，Agent 还会获得 `realtime_voice_status` 和 `realtime_voice_run`。后者只操控浏览器。

## 打断与停止

- 你开始说话后，下一个操作会等到这句话识别完成。已经在执行的操作不会因此中断。
- 新指令会替换正在执行的指令。
- 单独说出停止词会结束当前指令：停、停下、停下来、停止、停一下、快停、别动、住手、取消、算了、stop、cancel、halt、abort。识别完成后生效。
- “急停”按钮立即生效，并丢弃尚在识别中的语音。
- 关闭最后一个面板 5 秒后，从面板发起的任务会停止。

已经执行的操作不会撤销。

## 确认规则

本节适用于 `access: ask`。`full` 下不做任何确认。

需要批准的操作会等待你在面板中点击“确认执行”。60 秒后视为拒绝；没有打开的面板时立即拒绝。被拒绝的操作会结束当前指令。说“不”“取消”等词表示拒绝；只有开启 `confirm.byVoice` 后，说“确认”或 "confirm" 才算同意。

浏览器，默认 `risky`：

- 点击名称提示发送、删除、付款等含义的元素，或提交非搜索表单的元素；
- 点击无法检查的元素；
- 填写密码、支付卡或一次性验证码字段；
- 在非搜索框的文本字段中按回车，以及其他一些按键和快捷键。

打开网址、下拉选择、滚动和后退不需要确认。`always` 会额外确认打开网址、下拉选择和后退。同意后会再次检查目标元素，如有变化则放弃操作。

桌面规则针对程序实际执行的每一个操作进行判断。默认 `risky`：

- 点击或拖动名称或动作提示发送、删除、付款等含义的元素；
- 点击没有名称的目标：每条指令询问一次；如果指令本身含有风险词，则每次都询问；
- 按回车，或带修饰键的 Delete、Backspace；
- 向密码字段输入，或键入带换行的文字；
- 插件不认识的操作。

`mutating` 会确认所有不只是观察的操作。`never` 只关闭逐项桌面确认；这一轮仍只能使用 `cua_run_code`，应用授权仍在语音面板中询问。

DSH 使用某个应用前的授权请求也显示在语音面板中。授予会话的授权（包括 `full` 下自动授予的）在该会话中一直有效。

桌面这一轮只能使用 `cua_run_code`，导入其他模块或调用系统命令的程序会被拒绝。这是文本检查，不是沙箱。

**局限。** 这些规则依据元素名称、表单信息和实际执行的操作。它们能降低风险，但无法识别所有危险操作。名称中性或缺失的按钮、键盘快捷键、边输入边保存的页面、选中即生效的下拉框，都可能不经提示就产生效果。对于丢失后无法承受的账号或数据，请不要无人值守使用。

## 隐私

| 数据 | 发往何处 |
| --- | --- |
| 麦克风音频 | 停顿检测在页面内完成。说完的句子发给 DSH 宿主，再交给识别器：宿主服务（DeepSeek 云端或本地，见上文）或 `asr.endpoint`。开启投机识别时，250 ms 停顿处的半句也会上传 |
| 指令和近期历史 | DSH 中配置的模型提供方 |
| 页面网址、标题、文本快照，以及之前步骤中的元素标签和输入文字 | 同一模型提供方 |
| 快速路径看到的窗口标题和控件文字 | 插件配置的模型（`model.provider` / `model.model`，否则为 DSH 默认模型） |
| 桌面指令和程序输出，如应用列表和无障碍树 | 执行它的会话所选的模型；两者都会保存在该会话的历史中 |
| 被操作窗口的截图 | 同一会话模型；DSH 将其保存在附件存储中 |

两种浏览器后端都会在快照中隐藏密码、支付卡（`autocomplete` 标记）和一次性验证码字段的值。页面或屏幕上的其他敏感文字会原样发给模型。快速路径会把当前窗口的控件文字发给配置的模型；这些文字按不可信数据处理。

每条指令结束后，面板会显示紧凑耗时，例如 `1.3s · 识别 0.3 · 决策 0.6 · 执行 0.2`。`VoiceState.timings` 只保留最近 20 条数字，不含任何文本。

默认的 `launch` 模式下，浏览器使用独立的用户数据目录 `$DSH_HOME/realtime-voice/chromium`（通常是 `~/.dsh/realtime-voice/chromium`），在其中的登录状态会保留。`attach` 模式下操控的是你正在运行的浏览器及其登录状态。ego lite 是你自己的 ego 浏览器。

## 配置

| 键 | 默认值 | 含义 |
| --- | --- | --- |
| `target` | `auto` | `auto`、`chromium`、`ego`、`desktop` |
| `access` | `full` | `full` 从不询问；`ask` 按 `confirm.*` 执行 |
| `vad.silenceMs` | `500` | 结束一句话的停顿时长，200–3000 |
| `vad.minSpeechMs` | `250` | 忽略更短的声音，50–2000 |
| `vad.maxSegmentMs` | `30000` | 超长语音在此切断，5000–110000 |
| `vad.speechThreshold` | `0.5` | 判定开始说话的概率阈值，0.1–0.95 |
| `asr.provider` | `auto` | `auto`、`host`、`deepseek`、`mock` |
| `asr.endpoint` | `https://api.deepseek.com/v1/tools/asr` | 直连 API；须为 HTTPS，或本机回环 HTTP |
| `asr.apiKeyEnv` | `DEEPSEEK_API_KEY` | 存放密钥的环境变量名 |
| `asr.timeoutMs` | `20000` | 直连 API 超时 |
| `asr.mockText` | `""` | `mock` 返回的文字 |
| `asr.speculative` | `true` | 250 ms 停顿时提前识别。云端按音频时长计费，作废的提前识别会重复计费 |
| `model.provider`、`model.model` | `""` | 两者都设置才生效，否则用 DSH 默认模型 |
| `model.reasoningEffort` | `""` | 留空则用该模型列出的最低档（`off`，否则 `none` / `minimal` / `low`）；不支持的值会被省略 |
| `model.timeoutMs` | `45000` | 单次模型调用 |
| `model.maxTokens` | `2048` | 单次模型调用 |
| `loop.maxSteps` | `15` | 每条指令的模型步数，1–60 |
| `loop.maxSnapshotChars` | `12000` | 发给模型的页面快照长度 |
| `confirm.browser` | `risky` | `risky`、`always`、`never`；仅 `access: ask` 时生效 |
| `confirm.desktop` | `risky` | `risky`、`mutating`、`never`；仅 `access: ask` 时生效 |
| `confirm.byVoice` | `false` | 是否接受口头同意；仅 `access: ask` 时生效 |
| `confirm.timeoutMs` | `60000` | 超时视为拒绝；仅 `access: ask` 时生效 |
| `chromium.mode` | `launch` | `launch` 或 `attach` |
| `chromium.endpoint` | `http://127.0.0.1:9222` | `attach` 使用的 CDP 地址 |
| `chromium.channel` | `""` | `chrome`、`msedge`、`chromium`；留空自动探测 |
| `chromium.executablePath` | `""` | 浏览器可执行文件 |
| `chromium.userDataDir` | `""` | 用户数据目录 |
| `chromium.headless` | `false` | 无窗口运行 |
| `ego.command` | `""` | `ego-browser` 路径；留空搜索 `PATH` 和 `~/.local/bin` |
| `ego.timeoutMs` | `30000` | 单次 ego 调用 |
| `desktop.reasoningEffort` | `low` | 桌面回合的推理档。留空则不改会话当前选择。默认 `low` 而不是 `off`，因为这一回合要核对消息收件人 |
| `registerTools` | `true` | 是否向 Agent 提供两个工具 |

覆盖配置时，写入 `$DSH_HOME/profiles/<name>/cordis.patch.yml`：

```yaml
- id: realtime-voice
  config:
    access: ask
    vad:
      silenceMs: 1000
    confirm:
      browser: always
```

patch 会替换该条目的整个 `config`，不会与之前的覆盖合并。要保留的非默认值都需要写上；省略的键取上表默认值。

## 故障排查

| 现象 | 检查项 |
| --- | --- |
| 侧边栏没有入口 | profile 带 Web UI；`--dump-config` 中有 `realtime-voice`；DSH 没有因版本不符而跳过该组合包 |
| 麦克风被拒绝或不可用 | 浏览器和系统权限；页面经 localhost 或 HTTPS 打开 |
| 语音识别不可用 | 登录 DeepSeek、准备本地模型，或设置 `DEEPSEEK_API_KEY` |
| 提示选择默认模型 | 在 DSH 中选默认模型，或设置 `model.provider` 和 `model.model` |
| 找不到浏览器 | 安装 Chrome 或 Edge，或设置 `chromium.executablePath` |
| 检测不到 ego | 设置 `ego.command` |
| 每一步都要等很多秒 | 主要是模型延迟。浏览器：把 `model.provider` 和 `model.model` 设为支持工具调用的快模型，并调低 `model.reasoningEffort`。桌面应用：默认把该回合降到 `desktop.reasoningEffort`（`low`）；留空则仍用会话当前档 |
| 桌面控制不可用 | 需 macOS 或 Windows；有打开且空闲、启用了 Computer Use 的会话 |
| 没人说话时操作一直等待 | 背景噪声被当作说话；调高 `vad.speechThreshold` |
| 一句话被切成两段 | 调大停顿滑块 |

## 测试情况

在 macOS 和 DSH 0.3.0-rc.5 上，用真实模型操作过计算器、文本编辑和微信。Windows 未经测试。

## 开发

```sh
pnpm install
pnpm typecheck
pnpm build
pnpm test
pnpm pack-check   # 打包到临时目录并检查内容
pnpm check        # 依次执行以上全部
```

## 致谢

[vad-web](https://github.com/ricky0123/vad)、[Silero VAD](https://github.com/snakers4/silero-vad)、[ONNX Runtime](https://github.com/microsoft/onnxruntime)、[Playwright](https://github.com/microsoft/playwright)、[ego lite](https://github.com/citrolabs/ego-lite) 和 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。再分发代码的许可证见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

桌面控制的思路参考了 MiniSkydive（MiG-NJU，Apache-2.0）、BlueSki（gvbytes，MIT）和 SkydiveKit（weishuyue，MIT），未复制任何代码。

本项目采用 MIT 许可证，见 [LICENSE](LICENSE)。
