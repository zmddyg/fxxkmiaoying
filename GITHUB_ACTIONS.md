# GitHub Actions 部署指南

v2.0 版本的 GitHub Actions 方案完全**零 CloudBase 依赖**、**零 npm 安装**，无需任何腾讯云密钥，开箱即用。

## 1. 生成 `function/plan.json`

本地编译课表（或用 `--from-plan` 离线更新课表）：

```sh
python 编译课表.py
```

## 2. 配置 GitHub Secrets 与 Variables

进入仓库 **Settings → Secrets and variables → Actions**：

### Secrets（仅需 2 个必填）

| 名称 | 必填 | 内容 |
| --- | --- | --- |
| `MIAOYING_PLAN` | 是 | `function/plan.json` 的 Base64 编码 |
| `MIAOYING_SESSION_TOKEN` | 是 | 秒应登录 token |
| `MIAOYING_NOTIFY_WEBHOOK` | 否 | 失败推送 Webhook URL（飞书 / 钉钉 / 企业微信 / Bark / Server 酱 / PushPlus） |

使用 GitHub CLI 一键写入：

```sh
python -c "import base64, pathlib, sys; sys.stdout.write(base64.b64encode(pathlib.Path('function/plan.json').read_bytes()).decode())" | gh secret set MIAOYING_PLAN
python -c "import json, pathlib, sys; sys.stdout.write(json.loads(pathlib.Path('运行状态/session.json').read_text(encoding='utf-8'))['token'])" | gh secret set MIAOYING_SESSION_TOKEN
```

### Variables

| 名称 | 说明 |
| --- | --- |
| `MIAOYING_ENABLE_SUBMIT` | 设为 `1` 启用自动定时签到；留空或设为 `0` 时仅允许手动 `workflow_dispatch` 运行只读检查 |
| `MIAOYING_NOTIFY_ON_SUCCESS` | 可选，设为 `1` 时每次成功也推送通知 |

## 3. 定时策略与防丢单机制

`.github/workflows/actions-checkin.yml` 已内置 5 个上课窗口（`07:50`、`10:00`、`13:50`、`15:45`、`18:20`）以及晚自习双次打卡窗口（周日至周四 `18:30` 签到与 `20:25` 签退）对应的 UTC 定时任务，每个窗口配置 2~3 次触发：

- 提前触发时脚本平滑等待至窗口开启后 5 秒立即提交；若同一晚同时命中 `18:20` 课堂与 `18:30` 晚自习，单次任务按顺序连续完成两者；
- 若单次触发被 GitHub 延迟或丢弃，第 2 次触发自动补位；
- 若第 1 次已成功，第 2 次用单次 `records()` 快检确认后秒退，绝不重复提交。
- 在 **Actions → Classroom attendance → Run workflow** 可随时手动触发只读检查或立即补签。
