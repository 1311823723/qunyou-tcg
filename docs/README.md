# 项目文档导航

这里是宝旅团 TCG 的文档入口。项目管理信息最后整理于 **2026-09-06**；文档描述本地仓库，线上状态须另行核验。

## 先看哪里

| 想了解什么 | 入口 | 维护内容 |
| --- | --- | --- |
| 项目是什么、如何运行 | [项目简介](../README.md) | 简介、开发方式、技术栈 |
| 现在做到哪里、验证到哪一步 | [项目状态](project-status.md) | 当前范围、验收记录、发布状态 |
| 下一步做什么、哪些问题还没解决 | [待办与路线图](backlog.md) | 优先级、状态、完成标准 |
| 为什么这样做、哪些约定应保留 | [决策记录](decisions.md) | 已确认的产品与技术选择 |
| 自动对战要达到什么要求 | [产品规格](auto-battle-product.md) | 功能需求、交互契约、交付阶段 |
| 当前自动模式支持什么 | [Beta 说明](auto-battle-beta.md) | 已实现能力、限制、使用说明 |

## 专题文档

- **规则与卡牌设计：**[规则](rules.md)、[关键词](keywords.md)、[设计原则](design-principles.md)、[流派](archetypes.md)。正式卡牌与预组数据分别在 `data/cards/`、`data/decks/`，管理文档不另存一份效果文本。
- **开发与界面：**[开发约定](../AGENTS.md)、[界面风格](style-guide.md)、[技能引擎](auto-battle-skill-engine.md)、[角色实现状态](auto-battle-character-status.md)。角色状态文档由脚本生成，按既有流程更新。
- **资产与制卡：**[制卡导出流程](card-export-workflow.md)、[资产存储](asset-storage.md)、[原画待办](card-art-source-backlog.md)。原画待办继续在专题文件维护。
- **实战与平衡：**[实战记录入口](../playtest/README.md)、[对局记录](../playtest/match-records.md)、[平衡笔记](../playtest/balance-notes.md)、[定位目标](../playtest/role-targets.md)、[卡牌及历史变更](../playtest/changelog.md)。
- **发布：**[发布检查清单](release-checklist.md)。检查通过不等于完成部署。
- **专题设计：**[KGY 骑士卡](kgy-rider-card-design.md)、[南山五反制流](nanshanwu-antimagic-design.md)。设计稿存在不代表已开放或已上线。

## 怎么维护

按发生的变化更新对应信息，不要求每次修改所有文档：

| 变化 | 更新位置 |
| --- | --- |
| 新需求、缺陷、后续建议 | 待办与路线图；涉及平衡或原画时链接专题记录 |
| 任务开始、实现完成、验证结果变化 | 待办状态 + 项目状态中的对应条目 |
| 确认或改变重要设计选择 | 决策记录 + 对应产品规格／风格指南 |
| 自动范围或玩家操作改变 | Beta 说明 + 产品规格 |
| 卡牌、规则或技能接口改变 | 按 AGENTS.md 和技能引擎约定同步专题文档 |
| 发布完成或回滚 | 发布清单逐项核验，再更新项目状态中的发布证据 |

需求确认由项目负责人决定，实施者随变更维护记录；真机／实战由实际执行者记录结果。不要虚构负责人、完成日期或发布结果。未确认的建议标明“建议”，发现旧记录失实时标明原因并修正当前摘要，历史验收记录保留当时的范围。

这里的状态和待办只描述事实与安排，不授权提交、推送或部署，也不设置自动定时维护。

- [对战可理解性实现与覆盖记录](auto-battle-explanations.md)：事件原因、确认预览、阻塞条件及未细分项。

## 微信图鉴小程序

- [架构与阶段计划](miniprogram-architecture.md)
- [WorkBuddy 接手清单](miniprogram-handoff.md)
- [上线检查清单](miniprogram-release-checklist.md)（账号、备案、域名、隐私指引、审核与发布）
- [本地运行说明](../miniprogram/README.md)

微信图鉴：[产品规格](miniprogram-product.md) · [验收记录](miniprogram-verification.md)（工程／浏览器／微信／真机分别记录）。

- [自动模式人机 v1](auto-battle-bot.md)：DeepSeek 提示词、报文、额度、配置和验收边界。
