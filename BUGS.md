# WorldState (statspanel) 已知问题与潜在 Bug 记录

> 审查日期：2026-08-16（v7.5.14 基线）
> 文档随版本更新，修复后条目标注 ✅ 与版本号。

## 一、已修复（近期，记录在案）

| 版本 | 问题 | 根因 | 状态 |
|:---|:---|:---|:---|
| v7.5.4 | 初始化检查漏模块过滤 | INIT_REQUIRED 过滤后 `!missing.includes('appearance')` 恒 true → 子字段检查无条件执行 | ✅ |
| v7.5.8 | 初始化检查仍查关闭模块 | appearance/affections 子字段分支缺 `isModuleOn` 守卫 | ✅ |
| v7.5.9 | 自定义模块无联动 | INIT_REQUIRED/enabledModules/一键全开/CHARACTER INIT 提示不含自定义模块 | ✅ |
| v7.5.10 | 记忆默认展开 + 滚动丢失 | `!== false` 把 undefined 当展开；#ws-mem-view 滚动未保存 | ✅ |
| v7.5.11-13 | 流式状态块裸露/闪烁/三提示条/露代码 | display:none 抖滚动→visibility 大空白→hljs 覆盖 code 颜色→兄弟选择器在 ST 结构下不可靠 | ✅ |
| v7.5.14 | 记忆展开状态 key 漂移 | toggle 记录「⭐示例角色」vs 渲染读「示例角色」（主角卡 ⭐ 前缀）→ 每次重渲染折叠 | ✅ |
| v7.5.19 | 模型整轮不更新状态（输出空 {} / memory-only 块糊弄） | 无「每轮必更字段」清单，空块格式校验合法 | ✅ v7.5.19 加 MANDATORY UPDATE 清单 + detectMandatoryMissing 软提示 |
| v7.5.19 | 隐私回归：v7.5.16 双角色示例用 RP 角色名 | 示例名违反红线（应通用名） | ✅ v7.5.19 改「示例角色」 |
| v7.5.19 | loadState IDB 异步竞态覆盖新聊天状态（会话串档点） | 状态存 IndexedDB 时，`IMG_DB.getState(chatId)` 异步回包无 chatId 校验——快速切聊天时旧聊天回包晚到，覆盖新聊天 worldState（多场景快速切换 = 串档） | ✅ v7.5.19 回包时校验 `getCurrentChatId() === reqChatId`，过期结果丢弃 |
| v7.5.20 | JSON 状态块留在消息里，下一轮进上下文（污染+费token） | 状态块 ```` ```json {...} ``` ```` 只做 DOM 隐藏（hideStateBlocks），prompt 组装时整块进上下文 | ✅ v7.5.20 学道渊正则：内置 ST 全局正则（promptOnly+runOnEdit+placement=AI_OUTPUT）从 prompt 剥离，显示层 CSS 不动 |

## 二、本次审查新发现

| 编号 | 严重度 | 问题 | 状态 |
|:---|:---|:---|:---|
| B1 | 高 | msgSnapshots 无容量上限 → 长聊天内存泄漏 | ✅ v7.5.15 加 SNAPSHOT_MAX 清理 |
| B2 | 中 | applyDiff add 对象无 npc_ 前缀 → 幽灵实体（worldState.示例角色 面板不识别） | ✅ v7.5.15 统一 npcKey |
| B3 | 中 | 自定义模块关闭后 NPC 卡仍渲染（3208 不查 cm.on） | ✅ v7.5.15 加 def.on 检查 |
| B4 | 低 | loadState IDB 分支跳过清理逻辑（图片/世界类型/玩家名实体） | ⏳ 待修（抽公共清理函数） |
| B5 | 低 | expandedSections 跨聊天残留 | ✅ v7.5.15 切聊天重置 |

### B4 详情（未修）
- **位置**：index.js ~841-847
- **问题**：状态存 IndexedDB（localStorage 满）时，loadState 走 IDB 异步分支，只做 `ensureNpcDefaults + renderPanel`，**跳过**超大图片清理 / 世界类型变更重建 / 玩家名 NPC 实体清理（860-900 的逻辑）。
- **修复方向**：抽公共清理函数，IDB 分支也调用。

## 三、设计权衡（非 bug，记录备查）

- **世界类型变更重建丢失玩家/世界自定义字段**：换世界=重置是设计（保留 NPC）。
- **resolveWorldType 关键词误判**：角色名含「仙」可能触发修仙 1 分——加权表设计，容忍低分误判。
- **saveSettings/saveState 双迁移竞争**：`__migrating` 锁下先到先迁移，后到者状态进 IDB——数据不丢。
- **extractDiff 数组值丢弃**：set/inc/add 传数组被 mergeOpValue 忽略——协议未用数组值，低风险。
- **流式隐藏 GENERATION_ENDED 300ms 恢复**：与 MESSAGE_RECEIVED 重判幂等，慢渲染由 MutationObserver 持续兜底。

## 四、待用户验证（诊断中）

- **设置界面开着时 LLM 输出完"状态没更新"**：诊断日志 v7.5.7 已加（console `🔍 输出后诊断`）——待贴日志定位是校验拦截/LLM 无变化/渲染三选一。
- **模块顺序拖拽"修改无用"**：v7.5.6 重排默认顺序 + getModuleOrder 补漏——待验证拖拽后列表重排。
- **流式隐藏体验**：v7.5.13 后待实测（单提示条 + 无代码露出）。

## 五、会话级存档审计（v7.5.19 验证）

> 任务「F-会话级存档」审计结论：statspanel 状态**本就按聊天隔离**（v7.4.9 发布起），各存储点逐一验证如下。本次只补了唯一真实缺口（IDB 异步竞态，见已修复表）。

| 存储点 | key | 隔离性 |
|:---|:---|:---|
| 世界状态（localStorage） | `statspanel_state_<chatId>` | ✅ per-chat |
| 世界状态（IndexedDB 兜底） | `st_<chatId>` | ✅ per-chat（v7.5.19 补竞态校验） |
| 更新日志 | `statspanel_state_<chatId>_ws_update_log` | ✅ per-chat |
| 图片文件/索引 | `statspanel_<kind>_<cid>_...` / `<kind>_<cid>_<npc>` | ✅ per-chat（cid 取 chatId） |
| 记忆条目（世界书内分组） | `statspanel:角色:<chatTag>:<kind>` | ✅ per-chat（chatTag 取 chatId；切聊天只激活当前聊天条目，其他 disable） |
| 记忆摘要 | `chat_metadata.statspanelSummary` | ✅ per-chat（随聊天文件走） |
| 删聊天清理 | CHAT_DELETED → 删该 chatTag 全部条目 | ✅ per-chat |
| 内存状态（worldState/preGenState/快照/展开态） | — | ✅ 切聊天全部重置 |
| 设置 / 记忆设置 / 每卡开关 | `statspanel_settings` 等 | 全局（设计如此：设置与开关本就跨聊天） |
| 记忆内容跨聊天共享 | 作者绑定书 | 设计如此：作者书 = 角色记忆（用户拍板），状态树才按聊天隔离 |

**已确认的理论风险（无实际触发路径，不改）**：
- `imgFileName`/`imgKey` 的 cid fallback `'g'`（index.js）：`getCurrentChatId()` 为空时共用——但图片含 tag+时间戳不撞名，且无选中聊天时不会传图。
- `chatTag()` fallback `'chat'`（memory-engine.js）：无聊天 id 时共用 tag——但记忆写入/激活均有 chatIdReady 守卫，消息处理时必有聊天 id。
