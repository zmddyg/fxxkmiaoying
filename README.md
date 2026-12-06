# fxxkmiaoying

秒应课堂与晚自习自动签到工具，支持 **腾讯云 CloudBase 云函数** 和 **GitHub Actions** 双部署模式。

## v2.0 核心架构（无数据库 / 零依赖 / 极低资源消耗）

- **单计划多活动支持**：同一份 `plan.json` 与同一套定时流水线同时支持 **课堂签到（5 个上课窗口）** 与 **晚自习签到（周日至周四 18:30 签到 + 20:25 签退，支持同日双次打卡防重）**。

- **彻底移除 CloudBase 数据库与 SDK**：不再创建 `miaoying_class_attendance_v1`，不再安装 `@cloudbase/node-sdk`，完全消除 PostgreSQL 核时消耗（原方案 12 天烧掉 `3037` 点导致体验版停机；新方案单月总消耗 `< 2` 点，效率提升超过 **1000 倍**）。
- **单次无状态闭环**：以秒应服务端 `baomingsWithCount` 回执接口作为唯一真值源，在单次调用内并发完成 `snapshot + sign → OSS 上传 → 媒体注册 → 提交 → 回执轮询确认`，端到端约 `1~1.8s`。
- **3 次精准窗口触发（`+1 / +5 / +9` 分钟）**：
  - 所有 5 个上课时段在东八区与 UTC 下均不跨小时，自动生成**精确到上课日期（日列表）**的定时规则，空跑次数归零。
  - 第 1 次（`+1 min`）直接完成签到并验证回执；第 2、3 次（`+5 / +9 min`）先用单次 `records()` 快检（约 `150ms`），已签即刻退出，首轮失败则自动补签；内置瞬态网络自动重试与同容器并发去重，绝不重复提交。
- **语义级规则校验**：仅在活动关闭、开启 Wi-Fi/支付/签名/定位围栏（无坐标）或新增未配置必填字段时停止，不再因修改活动标题、延期或调整非关键选项而误停。
- **零依赖极简产物**：云函数打包产物仅约 **20 KB**，纯 Node.js 20 标准库运行，冷启动极快。
- **可选异常/成功推送**：配置 `MIAOYING_NOTIFY_WEBHOOK`（支持飞书、钉钉、企业微信、Bark、Server 酱、PushPlus 或自定义 JSON Webhook），失败立刻推送，不再静默失联。

## 快速开始

### 1. 环境要求

- 本地编译：Python 3.10+，`pip install -r 秒应现场采集/requirements.txt`
- 云端运行：Node.js 20+（零第三方 npm 依赖）

### 2. 准备配置、课表与会话

1. 复制 `签到配置.example.json` 为 `签到配置.json`，填入活动 ID（或分享链接）与表单字段（姓名、学号等）。活动标题默认不限，也可按需在 `activities.class.title` 中指定。
2. 复制 `课表.example.json` 为 `课表.json`，填入带时区的课程时间（匹配北京时间 `07:50`、`10:00`、`13:50`、`15:45`、`18:20` 五个签到窗口）。
3. 扫码保存秒应登录会话：

```sh
python 秒应会话工具/miaoying_session.py recover
```

### 3. 编译课表与打包

```sh
python 编译课表.py --from 2026-12-06
python 打包.py
```

- 生成 `function/plan.json`、`定时触发器-北京时间.json`、`定时触发器-UTC.json` 以及约 20 KB 的 `秒应-CloudBase云函数.zip`。
- **离线更新课表**（如果已有旧版 `plan.json`，无需重新登录即可直接套用新课表）：

```sh
python 编译课表.py --from-plan old_plan.json --timetable 课表.json --from 2026-12-06
python 打包.py
```

### 4. 部署方式（二选一，或双活兜底）

- **GitHub Actions（推荐，免费且无需腾讯云）**：见 [GitHub Actions 部署指南](GITHUB_ACTIONS.md)。只需配置 `MIAOYING_PLAN` 和 `MIAOYING_SESSION_TOKEN` 两个 Secret。
- **腾讯云 CloudBase**：见 [CloudBase 部署指南](AGENT_DEPLOY.md)。上传 `秒应-CloudBase云函数.zip`，Node.js 20，入口 `index.main`，内存 **`128 MB`**，超时 **`15 秒`**，无需数据库。

## 本地测试

```sh
node --test 签到流程.test.js github-actions/runner.test.js
```

## 隐私说明

`签到配置.json`、`*课表*.json`、`function/plan.json`、`运行状态/`、`定时触发器-*.json` 和 `*.zip` 均已加入 `.gitignore`，请勿提交到公开仓库。本项目采用 [GNU GPL-3.0-only](LICENSE) 许可。
