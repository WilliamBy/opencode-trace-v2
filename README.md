# opencode-trace-v2

把 [opencode-trace](https://github.com/aixmoyu/opencode-trace) 的请求追踪能力搬到 OpenCode 2.x。

OpenCode 从 2.0 起换了插件接口：v1 插件是「默认导出一个函数、返回 hooks」，v2 要求「默认导出带 `id` 和 `setup` 的定义」。
上游 `@opencode-trace/plugin@0.0.7` 还是 v1 写法，装在 2.x 上会直接加载失败：

```
Plugin must export a default definition with an id and an effect or setup function
```

这个项目用 v2 的 `session.hook("http.request" / "http.response")` 重写了采集层，存储、解析、配置仍然复用官方的 `@opencode-trace/core`。
写出来的数据格式和原插件一致，现有的 CLI 和 Viewer 能直接读。

## 它能记什么

- 每一次模型请求的完整请求体和响应体
- 流式响应的原始 SSE（`<seq>.sse`），以及首 token / 末 token 时间戳（TTFT、TPOT 的原始数据）
- token 用量：输入命中 / 未命中、输出
- 会话标题、父会话、所在目录
- 辅助请求单独标记：`title`、`compaction`、`generate` 不会和主对话混在一起

## 安装

### 从 npm 装（推荐）

```bash
opencode plugin add opencode-trace-v2
```

OpenCode 会把包装进自己的插件缓存并写进全局配置，重启后生效。

### 从源码装

```bash
git clone https://github.com/WilliamBy/opencode-trace-v2.git ~/.config/opencode/plugins/opencode-trace
cd ~/.config/opencode/plugins/opencode-trace && npm install
```

Windows 下路径是 `C:\Users\<你>\.config\opencode\plugins\opencode-trace`。

这种方式不用改 `opencode.json`，OpenCode 会自动加载 `~/.config/opencode/plugins/` 下的插件包。
装完重启 OpenCode（或等配置热重载），`opencode plugin list` 里能看到 `opencode-trace local`。

## 使用

### 默认就开着

首次加载会生成 `~/.opencode-trace/config.json`，其中 `global_trace_enabled: true`，之后所有会话自动记录。
想关掉：

```bash
opencode-trace disable          # 全局关闭（需要另装 @opencode-trace/cli）
opencode-trace disable -l       # 只关当前项目
```

或者直接改 `~/.opencode-trace/config.json`。

### Agent 工具

插件注册了三个工具，只作用于当前会话：

| 工具 | 作用 |
| --- | --- |
| `trace_on` | 开启当前会话的记录 |
| `trace_off` | 关闭当前会话的记录 |
| `trace_status` | 查看 global / local / session 三层开关的生效情况 |

### 看记录

```bash
npx -y @opencode-trace/viewer@latest     # 网页版时间线、token 统计、TTFT
npx -y @opencode-trace/cli list          # 命令行列会话
```

## 数据放在哪

默认写 `~/.opencode-trace/<session-id>/`：

```
~/.opencode-trace/
├── config.json              # 开关与存储位置偏好
└── ses_xxx/
    ├── 1.json               # 完整请求 / 响应记录
    ├── 1.sse                # 流式响应原文
    ├── 1.parsed             # 解析后的对话缓存
    ├── timeline.ndjson      # 时间线索引（token、耗时）
    └── metadata.json        # 标题、父会话、目录
```

`config.json` 里把 `storage_preference` 设成 `local`，数据会写进项目的 `.opencode-trace/`。
每个会话也可以单独指定存储位置（session 级优先）。

## 和上游插件的差异

| 能力 | 上游 v1 插件 | 本插件 |
| --- | --- | --- |
| 采集方式 | patch 全局 `fetch` | `http.request` / `http.response` hook |
| 会话归属 | 读 `x-opencode-session` 请求头 | hook 直接提供 `sessionID` |
| 请求体 | 原样保存，gzip 请求体解析不出来 | 按 `content-encoding` 解压后再保存 |
| 会话元信息 | `session.created` / `session.updated` 事件 | `session.created` / `session.renamed` / `session.forked`，首次请求再补拉一次 |
| `/trace` 斜杠命令 | 有 | 没有（v2 的命令注册方式不同，未移植） |
| Agent 工具 | `trace_on` / `trace_off` / `trace_status` | 同名同行为 |

`/trace` 那套斜杠命令要的话可以补，v2 用 `ctx.command.transform` 注册，逻辑不复杂。

## 已知限制

- 走 WebSocket 的 provider 不经过 `http.*` hook，记不到（目前主流 provider 都走 HTTP）
- 请求被中断时不会有响应，那一条不会落盘，序号会出现空洞（不影响 Viewer 读取）
- 只支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 三种协议的解析——和上游一致，其他协议只存原始报文

## 开发

```
.
├── index.js        # 插件入口，Plugin.define({ id, setup })
├── package.json
└── README.md
```

依赖只有两个：`@opencode/plugin`（v2 插件接口，版本跟 OpenCode 走）和 `@opencode-trace/core`（存储与解析）。

改完不用构建，OpenCode 直接加载 `index.js`。验证方式：

1. 跑一次真实对话，看 `~/.opencode-trace/<session>/` 下有没有新记录
2. 用 `node --check index.js` 过一遍语法
3. 看 `~/.local/share/opencode/log/opencode.log` 里有没有 `failed to load plugin`

## 发布

```bash
npm login          # 或设置 granular automation token
npm publish        # 包里只有 index.js、README.md、LICENSE、package.json
```

发布后 `opencode plugin add opencode-trace-v2` 就能装。

## 许可

MIT
