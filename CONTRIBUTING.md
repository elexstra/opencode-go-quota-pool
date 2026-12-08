# Contributing

谢谢愿意搭把手。这个仓库很小，规则也少，主要是别让改动变得不可验证。

## 开发环境

- Node.js ≥ 23.8（`lib/index.js` 用 `zlib.zstdDecompress` 读 DSH 会话日志）
- 不需要安装依赖：插件只 import Node 内置模块，`npm install` 无事可做
- 想真机调试的话，按 README「安装」一节把本仓库 link 进 DSH profile

## 跑回归

```bash
npm test          # 等价于 node verify.mjs
```

`verify.mjs` 不连网、不起宿主，覆盖轮转判据、冷却、迁移、直通、用量解析与管理路由。
提交前请跑一遍；加了行为就补一个用例（`test('...', async () => { ... })`）。

## 目录

```
lib/index.js     宿主半：轮转池 + 用量抓取 + 路由
lib/client.js    web 客户端半：输入框下方的用量条
locale/          条形的中英文案
cordis.patch.yml bundle 插入配置
verify.mjs       本地回归
```

## 约定

- 中文注释写「为什么」，不复述代码做了什么；新增外部约束时注明来源。
- 只改达成目标必需的部分，不留被替换的旧实现、调试输出或第二套做法。
- 行为、配置项或路由变了，README 同步更新。

## 安全

- 不要在 issue、PR 或日志里贴 API key、控制台 cookie、`.credentials.yaml` 的内容。
- 凭据只走 DSH 凭据服务读写；`.gitignore` 已排除常见凭据文件名。
- 涉及凭据、请求头或本地文件的改动，请在 PR 描述里说明威胁面。

## 提 PR

1. 先开 issue 说清痛点（小改动可直接提 PR）。
2. 一个 PR 一件事；带上 `npm test` 的结果。
3. 被替换的旧代码、旧文件在同一 PR 里删掉。
