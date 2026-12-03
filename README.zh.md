# dsh-browser

给 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 用的浏览器自动化插件：一组 Playwright 驱动的 `browser_*` 工具，让 agent 能打开真实网页、点按钮、填表单、抓页面内容，还能截图存到工作区，再用 `read_image` 看一眼。

**每个会话有自己独立的页面**——同时开几个对话，各开各的网页，不会互相抢标签页。

English | [中文](README.zh.md)

---

## 0.2.0 改了什么

- **会话隔离**：一个浏览器进程，每个 Session 一个独立 page，并发会话互不干扰；子智能体也有自己的页面。
- **截图走宿主文件系统**：经 `ctx.fs` 写入，受工作区写权限约束，报告的是 PNG 真实像素尺寸（整页截图也是真实高度）。
- **支持取消**：点停止会中断正在进行的导航、点击或等待，不用干等它跑完。
- **配置键改成平铺**：和文档一致；旧版 `launch: { ... }` 写法仍然兼容。
- **`browser_install` 说实话了**：只做启动探测，不会下载浏览器，也不会关掉你正在用的页面。
- 新增 `headless`、`userDataDir` 配置，点击产生的新标签页会自动接管，`browser_eval` 结果有上限。

## 安装

从 GitHub 安装：

```sh
dsh plugin --profile web add github:STTP655/dsh-browser-sttp655
```

也可以下载本仓库的 tgz 后：

```sh
dsh plugin --profile web add <tgz 路径或地址>
```

或者在 GUI 里 **插件 → 添加插件**，选本地的包目录。

插件依赖 `playwright-core`（已声明），另外需要机器上有 Chromium 系浏览器。什么都不配时会依次尝试 `chromium`、`chrome`、`msedge` 三个通道，所以 Windows 上装了 Edge 或 Chrome 就能直接用。都没有的话：

```sh
npx playwright install chromium
```

只支持 Chromium 系浏览器（Chrome / Edge / Chromium），不支持 Firefox 和 WebKit。

## 工具

| 工具 | 作用 |
|---|---|
| `browser_open` | 打开（或复用）本会话的页面，可选直接导航到某个网址 |
| `browser_navigate` | 导航到网址并等待加载完成 |
| `browser_click` | 按 CSS 选择器点击；如果点开新标签页，会自动切到新页面 |
| `browser_type` | 往输入框填字，可选回车提交 |
| `browser_select` | 下拉框按 option 值选中 |
| `browser_screenshot` | 截图存成 PNG（可整页），返回路径和尺寸，配合 `read_image` 查看 |
| `browser_eval` | 在页面里执行 JS 表达式，返回 JSON 值，结果上限 10 万字符 |
| `browser_get_text` | 读取整页或某个元素的可见文本 |
| `browser_get_html` | 读取整页或某个元素的 outerHTML，可指定截断长度 |
| `browser_wait` | 等一会儿，用于加载慢或懒加载的页面 |
| `browser_close` | 关闭本会话的页面 |
| `browser_install` | 探测浏览器能否启动，不能则给出安装指引 |

## 配置

| 字段 | 默认值 | 说明 |
|---|---|---|
| `channel` | 自动（`chromium` → `chrome` → `msedge`） | 浏览器通道 |
| `executablePath` | — | 浏览器可执行文件绝对路径，优先级高于 `channel` |
| `headless` | `true` | 设为 `false` 显示浏览器窗口 |
| `userDataDir` | — | 指定目录可保留 Cookie 和登录状态 |
| `navigationTimeoutMs` | `30000` | 导航与操作的默认超时 |
| `viewport` | `1280×800` | 页面视口尺寸 |
| `screenshotDir` | `browser-screenshots` | 截图目录（相对会话工作区） |

写在 profile 的 `cordis.patch.yml` 里：

```yaml
- id: browser
  config:
    channel: msedge
    headless: true
    navigationTimeoutMs: 30000
```

## 常见问题

**启动失败，提示找不到浏览器。** 依次自动尝试 `chromium`、`chrome`、`msedge` 都失败了。跑一次 `npx playwright install chromium`，或者把 `channel` 设成 `msedge`／`chrome`，也可以用 `executablePath` 直接指到浏览器 exe。

**截图报“文件访问被拒”。** 截图必须落在会话工作区内。省略 `path` 用默认目录，或者传一个相对于工作区的路径即可；绝对路径写到工作区外面会被沙箱拒绝。

**多个对话同时开浏览器会互相干扰吗？** 不会。每个 Session 有自己的 page 和自己的操作队列，不同会话的调用可以并行。

**下次打开要重新登录。** 默认不保留浏览器配置。配一个 `userDataDir`（比如 `<工作区>/.browser-profile`）就能把 Cookie 和登录态留下来。

**想看着它点。** 配 `headless: false`，会弹出真实浏览器窗口。

## 许可证

MIT
