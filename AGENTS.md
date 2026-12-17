# Dispatch 开发约定

先读 [README](README.md) 和 [项目交接](PROJECT_PANORAMA.md)。依赖装在本项目，使用根目录 npm workspaces。

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run check:vision
npm run smoke
node docs/examples/vision-fallback.mjs
```

构建单平台安装包用 `npm run dist:mac`、`npm run dist:win` 或 `npm run dist:linux`。macOS 实包回环验证用 `node scripts/smoke-installed.mjs 路径`，路径指向应用内可执行文件。

默认验证只用本地夹具、隔离配置和模拟上游。真实模型、付费调用、其他设备和用户工作区放在独立的明确授权集成测试中。调用前说明执行器、模型、额度、任务和预计时间，结束报告耗时、结果、重试和已知用量。未知消耗保持未知。

用户明确配置目标、辅助和备援。保留网关接管前快照及恢复能力。外部效果不明时先核对，避免重复执行或自动重放。模型输出不能改写授权、加载代码或扩展数据范围。凭据、个人资料、日志、机器路径和运行产物不进入版本库。

结构和接口改动同步更新 INDEX、项目全景、相关测试和验证说明。
