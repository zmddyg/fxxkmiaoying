# CloudBase 部署指南

v2.0 架构完全无状态，**不需要**文档型数据库，**不需要** PostgreSQL，**不需要**安装 npm 依赖。

## 1. 本地编译与打包

```sh
python 秒应会话工具/miaoying_session.py recover
python 编译课表.py
python 打包.py
```

产物：
- `秒应-CloudBase云函数.zip`（约 20 KB）
- `定时触发器-北京时间.json` / `定时触发器-UTC.json`（每节课仅 3 次触发：`+1 / +5 / +9` 分钟，精确到上课日期）

## 2. 创建或更新云函数

在腾讯云 CloudBase 控制台创建（或更新）普通云函数：

| 配置项 | 推荐值 |
| --- | --- |
| 运行环境 | `Node.js 20` |
| 执行方法 | `index.main` |
| 内存 | `128 MB` |
| 超时时间 | `15 秒` |
| 数据库 | **无需配置**（如旧环境有未用的 PostgreSQL/文档库，可忽略或清理，本函数完全不调用） |

上传 `秒应-CloudBase云函数.zip`。

## 3. 配置环境变量

| 环境变量 | 必填 | 说明 |
| --- | --- | --- |
| `MIAOYING_SESSION_TOKEN` | 是 | 秒应登录 token（位于 `运行状态/session.json`） |
| `MIAOYING_ENABLE_SUBMIT` | 是 | 设为 `1` 开启正式签到；设为 `0` 仅观察定时触发 |
| `MIAOYING_NOTIFY_WEBHOOK` | 否 | 异常告警 Webhook URL（支持飞书 / 钉钉 / 企业微信 / Bark / Server 酱 / PushPlus） |
| `MIAOYING_NOTIFY_ON_SUCCESS` | 否 | 设为 `1` 时每次签到成功也推送通知（默认仅失败推送） |
| `MIAOYING_BUDGET_MS` | 否 | 单次内部时间预算，默认 `13500` ms |

## 4. 连通性自检与导入定时触发器

在控制台使用测试事件检查账号与活动规则（不传入 `day`/`slot` 时自动选取下一次课程）：

```json
{"mode":"probe"}
```

返回 `probe_ok` 即说明 token 有效、活动规则兼容。

随后在「定时触发器」中导入与云端时区匹配的触发器配置（腾讯云国内区一般为北京时间 `定时触发器-北京时间.json`），将 `MIAOYING_ENABLE_SUBMIT` 设为 `1` 保存即可。

## 常见日志状态

- `submitted`：本次签到成功并读到 `isPassSecurity = true` 的服务端回执。
- `existing_submitted`：该时段此前已签到，未重复提交。
- `reauthorization_required`：秒应 token 过期，重新运行 `miaoying_session.py recover` 并更新 `MIAOYING_SESSION_TOKEN`。
- `activity_rules_changed` / `activity_closed`：活动关闭或开启了新增必填项/围栏等不兼容规则，需重新核对活动并编译部署。
