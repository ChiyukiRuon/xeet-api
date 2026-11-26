# xeet-api

自部署 xeet Playground 和 HTTP 渲染接口。浏览器从本站加载 WASM 和字体。API 支持用公开 X 帖子链接或本地帖子数据生成 PNG。

在仓库根目录创建 `.env`，写入 `API_KEY=<随机密钥>`，然后运行：

```sh
docker compose up -d --build
```

打开 <http://localhost:3000/> 使用 Playground。程序调用方式、部署参数与验收步骤见 [部署与 API 文档](docs/api.md)。

原项目: [xeet](https://github.com/rauchg/xeet)