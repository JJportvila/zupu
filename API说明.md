# 黄氏族谱 — 手机 App 对接说明

接口文档（OpenAPI 3，可导入 Postman / Swagger / 代码生成器）：https://zupu.stret.net/api-docs.json

- 全部是 HTTPS + JSON，与语言无关。Android（Kotlin/Retrofit）、iOS（Swift/URLSession）、Flutter、React Native 都能用 OpenAPI 生成器直接生成客户端。
- 登录：POST /api/member/login → 返回 token；之后每个请求带 `Authorization: Bearer <token>`，30 天有效。
- 写操作必须带请求头 `X-Requested-With: zupu`。
- 离线读书：下载 /api/people（全部人物）、/data/book.json（全书文字）、/img/book/NNNN.jpg（书页）即可本地使用。
- 现在的网站已是 PWA：手机浏览器“添加到主屏幕”即可当 App 使用。
- 管理员后台只在网页端（/admin），App 只面向会员和访客。
