# 借一下鼠标 (Borrow Mouse)

发给同事一段网页操作录屏。他可以按暂停，从那一秒拉起一个独立的真实 Chromium 接手继续操作，最后把两条路径并排同步对比。

录屏文件只是像素，没法点进去试另一种输入。DOM 回放（类似 rrweb）又只有空壳节点，接管不了活着的 JavaScript 状态。这个工具把本机真实浏览器、CDP 网络录制回放和帧流对比接在一起，目标网站不用改一行代码。

## 快速运行

环境要求：
- Node.js >= 22（在 Node v24.21.0 上实测通过，直接用原生 `globalThis.WebSocket` 连 CDP）
- 本机装有 Chromium 内核浏览器之一：Playwright Chromium、Google Chrome 或 Microsoft Edge（也可用环境变量 `CHROME_PATH` 指定可执行路径）

```bash
npm install
npm test
npm start
```

服务默认仅监听本机回环地址 `http://127.0.0.1:4180`（强制同源 WebSocket `/ws` 校验与 DNS Rebinding 防护，并默认屏蔽云元数据 SSRF 地址）。可用 `--port` / `PORT` 改端口、`--host` / `HOST` 显式指定监听网卡、或传入 `--block-private-network`（`BLOCK_PRIVATE_NETWORK=1`）禁止录制内网地址（保留内置 `/demo/` 页面）。启动后浏览器打开该地址即可使用。

## 上手试一圈

仓库带了一个不依赖任何 SDK 的测试页面 `http://127.0.0.1:4180/demo/search.html`（SpaceFinder 场地搜索）。默认版本 `v1.4.2` 藏了一个真实的并发竞态加脏缓存 bug：

1. 在顶部输入 `http://127.0.0.1:4180/demo/search.html`（或任何公开网址如 `https://example.com`），点「启动浏览器并录制」。
2. 在画布输入中文“上海”，点「可立即预订」，隔 200ms 左右连续点中「含投影仪」和「50人以上」。服务端 `/api/demo/spaces` 对 2 个条件组合故意慢了 650ms 返回，3 个条件只用 160ms。晚到的旧请求把列表覆盖成 0 条，顺带写坏了前端缓存。
3. 点结束录制，把地址栏生成的分享链接 `/?session=<id>` 发给另一端打开（新开标签页模拟同事也行）。
4. 拖动底部时间轴停在列表变空的秒数，点「从这里接手真实浏览器」。右侧会拉起独立的无头 Chromium，把 0 到接手点之间录下的请求与操作重新跑一遍，然后交出真实鼠标。
5. 在右栏把“上海”删掉一个字变成“上”，避开脏缓存，场地列表立刻恢复。点「完成接手，并排对比」，时间轴从分叉秒数向下长出第二条橙色分支。左右两只鼠标分叉前完全同步，分叉后各自走自己的结果。
6. 在底部对照输入框填入修复地址（对 `/demo/search.html` 会自动预填 `?fix=1`）。后台用同一份原操作再跑出第三栏，同屏对比原操作出错、同事改操作绕过、代码修复后通过三种结果。

## 为什么这样实现

写代码时踩出来几个取舍：

**为什么用本机 Chromium + Raw CDP，而不是内嵌 `iframe` 或 DOM 录放？**
早先试过用 `iframe` 配 `dispatchEvent` 模拟，很快撞上两堵墙。第一，跨域网站根本嵌不进 `iframe`。第二，JS 合成鼠标事件的 `isTrusted` 是 `false`，原生 CSS `:hover` 伪类和原生 `<select>` 都触发不了。改走 `src/server/cdp-client.mjs` 直接发内核级 `Input.dispatchMouseEvent` 和 `Input.insertText` 之后，中文输入法、悬停动效、外网跳转都能跑通。代价是每次录制或接手都要拉起一个 headless Chromium 实例。

**为什么离线网络回放要多记一个 `latencyMs`？**
刚开始在 `src/server/network-recorder.mjs` 回放阶段，只要命中录制队列就立刻调用 `Fetch.fulfillRequest` 返回。结果在 `SpaceFinder` 复测时翻车了。0ms 瞬时返回直接抹平了原本 650ms 与 160ms 的并发时间差，接手那一瞬间右栏直接显示 2 条结果，复现不出左栏的 0 条空态。后来我们在录制阶段盯住 `Network.requestWillBeSent` 到响应到达的耗时 `latencyMs`。回放时对 `XHR`/`Fetch` 异步等待对应毫秒再 `fulfillRequest`，同时把快进阈值放宽到 900ms，交接前等在途响应全落定再调 `Fetch.disable` 切回直连。改完后接手瞬间的页面状态就能完全对上，而且 0 到接手点之间所有写请求不会真打到业务后端。

**为什么看回放不直接开着三个浏览器实时同步？**
三个 `1024x640` 浏览器同时跑 `Page.startScreencast` 很吃机器资源，进度条也没法随手倒着拖。所以回放和对比态（`src/web/playback-stage.js`）播的是落盘的 JPEG 帧流，再在上面叠画插值出来的矢量鼠标与点击波纹。只有点「接手」或触发第 3 栏对照重放那会儿才跑活浏览器。

## 目录结构

```text
src/
  shared/
    protocol.mjs           # 默认端口 4180、视口 1024x640 与 schema 常量
  server/
    browser-finder.mjs     # 自动探测 Playwright Chromium / Chrome / Edge
    cdp-client.mjs         # 基于原生 WebSocket 的 Raw CDP 客户端
    network-recorder.mjs   # CDP Fetch 拦截：录耗时、隔离回放、交接切直连
    browser-session.mjs    # 进程托管、同窗拦截 _blank、推流与快进重放
    store.mjs              # data/sessions/<id>/ 下帧图与事件索引读写
    index.mjs              # HTTP 静态托管、REST API、/ws 网关与示例接口
  web/
    index.html             # 工作室主页面
    styles.css             # 暗夜工作室样式与 1/2/3 栏自适应布局
    live-stage.js          # 远程操控 Canvas 与中文 IME 代理输入
    playback-stage.js      # LRU 帧缓存与矢量鼠标/波纹叠加播放
    app.js                 # 状态流转、?session=<id> 分享与 SVG 分叉时间轴
    demo/search.html       # 零侵入测试页（未引入任何录制脚本）
```

## 当前边界

- 接手点之后如果点进了原录像没请求过的新接口，目标测试环境当时必须还能访问，且本机具备对应鉴权上下文。不过 `0 -> fork` 之前的 Cookie 和 `localStorage`/`sessionStorage` 会在新实例启动时带过去。
- 这套工具覆盖所有能放进 Chromium 跑的网页和 Web 应用。宿主机上的本地原生桌面软件（非浏览器窗口）不在这版能力范围内。

## 开源协议

[MIT](LICENSE)
