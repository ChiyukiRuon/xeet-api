# 部署与调用

## 部署

需要 Docker 和 Compose。首次构建需要访问 npm 和 GitHub。浏览器 WASM 优先从本地缓存读取，缺失时从官方 Playground 下载。构建脚本校验 WASM、胶水代码及字体包的组合摘要。容器运行时使用镜像内的资源。`post` 可离线渲染，`url` 模式以及 Playground 的联网解析需要能够访问 X、媒体和相关卡片站点。

若官方旧版资源返回 404，可从已有部署恢复相同版本的两个文件。以下命令在项目根目录执行，构建时仍会校验摘要。缓存不随 Git 分发。

```sh
bundle=0f4aecad2e6c084a
mkdir -p "scripts/wasm/$bundle"
for file in xeet_wasm.js xeet_wasm_bg.wasm; do
    docker compose cp "xeet:/app/public/wasm/$bundle/$file" "scripts/wasm/$bundle/$file"
done
```

在根目录的 `.env` 中设置 `API_KEY`。可用 `openssl rand -hex 32` 生成。默认监听宿主机的 `127.0.0.1:3000`，可通过反向代理发布 HTTPS，或在 `.env` 中设置 `BIND_ADDRESS` 和 `PORT` 修改监听地址。渲染线程数由 `XEET_WORKERS` 控制，默认为 1，可选 1 至 8。每个线程各自加载引擎和字体。

```sh
docker compose up -d --build
curl -fsS http://localhost:3000/healthz
```

首页和健康检查可直接访问。网页自带的解析接口全站共享每分钟 30 次的额度。程序接口使用 `Authorization: Bearer <API_KEY>`。程序请求体上限为 2 MiB，等待队列最多容纳 8 个任务，成功结果最多缓存 60 秒。

## 构建与运行时代理

如果已经在 `.env` 配置了 `XEET_X_PROXY`，直接运行 `docker compose up -d --build` 即可。Compose 会将同一地址传给构建阶段的 `HTTP_PROXY` 和 `HTTPS_PROXY`，用于 npm 安装依赖、Git 获取上游源码和 curl 下载 Playground WASM。代理地址须从构建容器可达。如果代理运行在 NAS 上，请填写它监听的局域网地址。

运行时，`XEET_X_PROXY` 用于访问 X、固定媒体域名、官方 oEmbed 及启用后的 FxTwitter，其他链接通过带公网地址校验的直连访问。拉取 Docker 基础镜像使用 Docker 引擎自身的网络配置。

## 推文解析回退

当 X 返回的页面缺少推文数据（`404 not_found`）时，接口和 Playground 会尝试通过 X 官方 oEmbed 获取作者和正文。oEmbed 模式下配图可能只显示为链接。若官方接口也无法访问该帖子，会保留 404。上游异常返回 502，整体超时返回 504。

如需在回退时优先获取头像和配图，在 `.env` 中设置 `XEET_FXTWITTER=true`，然后运行 `docker compose up -d`。此选项默认关闭。启用后，服务会先把公开推文 ID 发给第三方 `api.fxtwitter.com`，从 `pbs.twimg.com` 下载头像和最多四张配图或视频封面。若获取失败，再尝试官方 oEmbed。FxTwitter 查询最多尝试两次，分别等待 8 秒和 4 秒。中等尺寸配图获取失败时会尝试较小版本。开启此选项后，单次任务的总超时为 32 秒，临时回退到 oEmbed 的结果不缓存。原解析成功或直接传入 `post` 时不会调用备用接口。

## 生成图片

下面的命令假设当前 shell 已设置 `API_KEY`。默认返回 JSON，把请求地址改为 `/api/v1/render?format=json` 效果相同。

```sh
curl -sS http://localhost:3000/api/v1/render \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    -d '{"post":{"text":"你好，世界 👋"},"options":{"width":390,"theme":"dark","dpr":2}}'
```

成功时 `data.image.mimeType` 为 `image/png`，`data.image.base64` 可解码为 PNG。直接保存图片时使用 `format=png`：

```sh
curl --fail -sS 'http://localhost:3000/api/v1/render?format=png' \
    -H "Authorization: Bearer $API_KEY" -H 'Content-Type: application/json' \
    -d '{"post":{"text":"你好，世界 👋"}}' -o post.png
```

使用链接时将 `post` 替换为 `"url":"https://x.com/jack/status/20"`。两者必须且只能提供一个。`options` 支持 xeet 的 `width`、`dpr`、`theme`、`surface`、`fontScale` 和 `expanded`。[上游参数说明](https://github.com/rauchg/xeet#api)

## 翻译和独立媒体

`POST /api/v1/render?format=json` 可同时返回卡片和媒体列表。旧版 PNG、JSON 和离线 `post` 用法保持兼容。译文直接排入卡片，双语模式保留原文。生成双语或仅译文卡片时会自动展开正文，超过引擎排版预算或翻译失败时回退到原文。

```json
{
    "url": "https://x.com/jack/status/20",
    "translation": {
        "enabled": true,
        "provider": "api",
        "mode": "bilingual",
        "target": "zh-CN",
        "skipSameLanguage": true
    },
    "includeMedia": true,
    "includeQuotedMedia": false
}
```

### 由 API 翻译

在 `.env` 中配置兼容 OpenAI Chat Completions 的服务并运行 `docker compose up -d`。不要将模型密钥放入请求体或插件配置。

```dotenv
TRANSLATION_BASE_URL=https://example.com/v1
TRANSLATION_API_KEY=
TRANSLATION_MODEL=
TRANSLATION_TARGET=zh-CN
```

`provider` 默认为 `api`。设置 `mode: "translated"` 仅显示译文。接口优先使用帖子语言标记，并通过字符特征识别中文、日文、韩文。仅有链接、提及和表情的内容会跳过翻译。译文由服务端配置的模型生成，发送前会将链接、提及、话题和常见表情替换为占位符。模型调用最多等待 20 秒，成功响应在内存中缓存 15 分钟。未配置模型或模型不可用时保留原卡片。

翻译成功时，双语和仅译文卡片都会在译文上方显示模型名，例如「由 gpt-4.1-mini 翻译自日语」。原文语言未知时显示目标语言。API 优先读取模型响应中的 `model`，缺失时使用 `TRANSLATION_MODEL`。DeepSeek 模型在 PNG 中显示随服务打包的标志，空间不足时改用「DeepSeek」文字。`/api/v1/explain` 使用文字表示标志。JSON 响应的 `data.translation.model` 保留具体模型名，`data.translation.text` 只包含译文。

### 由 AstrBot 翻译

插件选择 `astrbot` 时，API 无需配置翻译模型。首次请求返回原卡片。如果 `data.translation.status` 为 `pending`，将 `data.translation.input` 交给模型并保留形如 `⟦1⟧` 的占位符。再向相同接口提交以下 JSON，对已解析的帖子重绘，省去重复抓取。

```json
{
    "renderToken": "使用上次响应中的 data.renderToken",
    "translation": { "text": "早上好！⟦1⟧", "model": "deepseek-chat" }
}
```

`translation.model` 是可选的公开模型名，限 128 个字符以内的单行文本。省略时保留原有排版。翻译状态还包括 `translated`、`skipped`、`unavailable`。客户端应始终保留首次请求的卡片，以便在模型调用或重绘失败时继续发送。需要翻译状态或临时地址时请用 JSON 格式。

### 下载媒体

`data.media` 按帖子顺序列出 `type`、`width`、`height`、`quoted` 和相对地址 `url`。用同样的 Bearer 鉴权请求 `GET /api/v1/media/<令牌>/<序号>`。反向代理需同时放行此路径。临时令牌和重绘数据只在当前进程内有效，最多保留 3 分钟、100 条或 64 MiB，重启失效。多实例部署时应让后续请求到达同一实例。

- 默认优先原图，单图最多 12 MiB。追加 `quality=preview` 可优先读取卡片内的图片。
- 视频和 GIF 优先返回 MP4。可通过 `maxVideoMB` 设置 1 至 50 MiB 的单个视频上限，默认 50。服务根据时长和码率选择版本并在下载时校验大小。若无法取得视频或原图，可能返回封面或缩略图，调用端应检查 `Content-Type`。
- 只允许从已解析帖子的固定 X 媒体域名下载。纯文字 oEmbed 无独立媒体，`includeQuotedMedia` 默认关闭。

## 排版报告与错误

`POST /api/v1/explain` 接受相同请求体，返回的 `data` 为排版报告，其中包括尺寸、行数和截断状态。所有 JSON 成功响应都有 `ok: true` 和 `error: null`。两种图片格式和排版接口使用同样的 JSON 错误结构：

```json
{
    "ok": false,
    "data": null,
    "error": { "code": "INVALID_FORMAT", "message": "Unsupported response format" },
    "requestId": "8a7283db-f223-4248-8286-c55b978a7c71"
}
```

调用方先判断 HTTP 状态码，再读取响应体。常见状态包括 400 输入或格式错误、401 鉴权失败、413 超限、502 上游解析失败、503 队列已满和 504 超时。所有响应都带有 `X-Request-Id`，错误日志包含相同的标识。

本地开发使用 Node.js 24、Git 和 curl。运行 `npm ci`、`npm run build`、`npm test`，然后设置 `API_KEY` 并运行 `npm start`。验收时先用上述本地帖子检查 JSON、PNG 和排版报告，再用实际部署网络测试一条有头像和配图的公开帖子。
