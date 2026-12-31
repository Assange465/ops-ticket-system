# 运维工单系统

给海外和多机房运维团队用的开源工单系统。一张工单从建单走到结单，备件、上门、审核、客户关单都在同一个地方。

> 当前版本 0.1.0，见 [更新记录](CHANGELOG.md)。正式使用前请先用自己的流程试跑一遍。

## 主要特点

- **状态自动推算**：状态由备件、上门、审核、关单这些事实算出来，不能手工改，也不会被别人改回去
- **多次上门**：二次上门新增一条记录，不覆盖第一次
- **结单有检查**：没审核、客户没关单、超时没写原因，都不能直接结单
- **多人同时操作不丢数据**：不同的修改会合并，同一处修改会提示冲突，每次修改都有记录
- **SLA 可信**：按机房时区、工作日和当地节假日计算，由服务器预警，可发到飞书或企业微信群
- **可接开源库管系统**：盘点、调拨、扫码、低库存提醒交给 [InvenTree](https://github.com/inventree/InvenTree)，领用和退回自动同步，见 [库管系统](docs/inventory.md)
- **可接 AI 工具和其他程序**：Claude Code、Codex 等通过 MCP 连接，程序走 REST API，权限和本人一样，见 [API 和 AI 接入](docs/api.md)
- **四种角色**：TAM、库管、二线支持、一线工程师，各有自己的工作页，权限由后端控制

## 安装

```bash
git clone https://github.com/Assange465/ops-ticket-system && cd ops-ticket-system
docker compose up -d --build --wait
docker compose logs app | grep 初始密码
```

打开 http://localhost:3000 ，用 `admin` 登录。这样启动只有自己的电脑能访问。

**要放到服务器上给别人用，先看 [上线和安全](docs/security.md)。** 备份、恢复和升级见 [部署说明](docs/deploy.md)。

想先看效果，可以在空库里写入虚构的演示数据：`docker compose exec app node server/src/seed.ts`。演示账号的密码是公开的，系统能被别人访问时会自动停用它们。

## 开发

本地运行和协作规则见 [AGENTS.md](AGENTS.md)，模块分工见 [docs/modules](docs/modules/README.md)。

## 许可证

[AGPL-3.0](LICENSE)。你可以自由使用、修改和分发。如果改了代码并通过网络提供给别人使用，需要向这些使用者公开改过的源码，并把 `SOURCE_URL` 改成对应的地址。
