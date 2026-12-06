"""Compile timetable and Miaoying activity config into a lightweight stateless cloud plan."""

from collections import defaultdict
from datetime import date, datetime, timedelta, timezone
from hashlib import sha256
import argparse
import json
from pathlib import Path
import sys

import requests


ROOT = Path(__file__).resolve().parent
sys.path[:0] = [str(ROOT / "秒应现场采集"), str(ROOT / "秒应会话工具")]

from attendance_api import AttendanceAPI, _ATTENDANCE_ACTIVITY_QUERY
from attendance_form import occurrence, prepare_form, prepare_identity, prepare_location
from attendance_jobs import load_settings
from attendance_schedule import planned_slots
from attendance_service import activity_id
from class_reminders import SHANGHAI, load_schedule
from miaoying_session import STATE_DIR, load_state


# Three in-window triggers (+1, +5, +9 min): stays inside one clock hour for all 5 windows
# in both Asia/Shanghai and UTC, enabling exact day-of-month cron rules with zero wasted runs.
OFFSETS = (1, 5, 9)
PHOTO_MARKER = "placeholder.jpg"
PHOTO_SOURCE = ROOT / "function" / "black.jpg"
VOLATILE = {"isClosed", "isRemove", "publishResult"}


class OfflineFormSerializer(AttendanceAPI):
    """Reuse normal payload validation without HTTP transport."""

    def _gql(self, operation, status, query, variables):
        if operation != "createBaomingByInput":
            raise RuntimeError("unexpected serializer operation")
        self.payload = variables["input"]
        return {operation: {"_id": "offline-serialization"}}, 200


def write_json(path, body, *, readable=False):
    options = {"indent": 2} if readable else {"separators": (",", ":")}
    path.write_text(json.dumps(body, ensure_ascii=False, **options) + "\n", encoding="utf-8")


def _numbers(values):
    return ",".join(map(str, sorted(values)))


def _cron_lines_exact(times):
    """Generate zero-waste exact day-of-month cron lines grouped by (year, month, hour, minutes)."""
    by_slot = defaultdict(lambda: {"minutes": set(), "days": set()})
    for at in times:
        key = (at.year, at.month, at.hour)
        by_slot[key]["minutes"].add(at.minute)
        by_slot[key]["days"].add(at.day)

    merged = defaultdict(list)
    for (year, month, hour), group in sorted(by_slot.items()):
        sig = (year, month, tuple(sorted(group["minutes"])), tuple(sorted(group["days"])))
        merged[sig].append(hour)

    lines = []
    for (year, month, minutes, days), hours in sorted(merged.items()):
        lines.append(f"0 {_numbers(minutes)} {_numbers(hours)} {_numbers(days)} {month} * {year}")
    return lines


def _cron_lines_by_year_days(times):
    """Merge months within each year while preserving exact day-of-month sets."""
    by_slot = defaultdict(lambda: {"minutes": set(), "days": set(), "months": set()})
    for at in times:
        key = (at.year, at.hour)
        by_slot[key]["minutes"].add(at.minute)
        by_slot[key]["days"].add(at.day)
        by_slot[key]["months"].add(at.month)

    merged = defaultdict(list)
    for (year, hour), group in sorted(by_slot.items()):
        sig = (year, tuple(sorted(group["minutes"])), tuple(sorted(group["days"])), tuple(sorted(group["months"])))
        merged[sig].append(hour)

    lines = []
    for (year, minutes, days, months), hours in sorted(merged.items()):
        lines.append(f"0 {_numbers(minutes)} {_numbers(hours)} {_numbers(days)} {_numbers(months)} * {year}")
    return lines


def _cron_lines_wildcard_days(times, *, split_years=True):
    groups = defaultdict(list)
    for at in times:
        groups[at.year if split_years else None].append(at)
    lines = []
    for _, items in sorted(groups.items(), key=lambda pair: pair[0] or 0):
        minutes_by_hour = defaultdict(set)
        for at in items:
            minutes_by_hour[at.hour].add(at.minute)
        hours_by_minutes = defaultdict(list)
        for hour, minutes in sorted(minutes_by_hour.items()):
            hours_by_minutes[tuple(sorted(minutes))].append(hour)
        days = {at.date() for at in items}
        day = str(next(iter(days)).day) if len(days) == 1 else "*"
        months, years = {at.month for at in items}, {at.year for at in items}
        for minutes, hours in hours_by_minutes.items():
            lines.append(f"0 {_numbers(minutes)} {_numbers(hours)} {day} {_numbers(months)} * {_numbers(years)}")
    return lines


def cron_config(occurrences, cron_timezone, offsets=OFFSETS):
    times = []
    for item in occurrences:
        opening = datetime.fromtimestamp(item["opens"] / 1000, cron_timezone)
        for offset in offsets:
            times.append(opening + timedelta(minutes=offset))

    for builder in (
        _cron_lines_exact,
        _cron_lines_by_year_days,
        lambda t: _cron_lines_wildcard_days(t, split_years=True),
        lambda t: _cron_lines_wildcard_days(t, split_years=False),
    ):
        rules = builder(times)
        if len(rules) <= 10:
            return {
                "triggers": [
                    {"name": f"class_time_{index}", "type": "timer", "config": line}
                    for index, line in enumerate(rules, 1)
                ]
            }
    raise ValueError("CloudBase 定时器超过单函数 10 条限制。")


def _build_occurrences(config, timetable_path, target, account, job=None, venues=None, first_day=None):
    rows = load_schedule(timetable_path)
    if not rows:
        raise ValueError("课表为空。")
    first = min(course.start.date() for course in rows)
    last = max(course.start.date() for course in rows)
    if first_day is not None and first_day > first:
        first = first_day
    if first > last:
        raise ValueError("选定日期范围没有课程。")

    occurrences = []
    for item in planned_slots(timetable_path, first, last, title=job.title if job else None):
        if item["kind"] != "class":
            continue
        if len(item["courses"]) != 1:
            raise ValueError(f"同一时段有多节课，需先核对课表 {item['remind_at']}。")
        day, slot, opens, closes = occurrence(config, item)
        opens_ms = int(opens.timestamp() * 1000)
        key = sha256(f"{target}|{account}|{day}|{slot}".encode()).hexdigest()[:32]
        suffix = sha256(f"{key}|black-285-v1".encode()).hexdigest()[:12]
        location = prepare_location(config, item, job, venues) if job is not None else None
        occurrences.append({
            "day": day,
            "slot": slot,
            "opens": opens_ms,
            "closes": int(closes.timestamp() * 1000),
            "key": key,
            "photo": f"{opens_ms}-{suffix}.jpg",
            **({"location": location} if location else {}),
        })
    if not occurrences:
        raise ValueError("课表里没有匹配到可用的课堂窗口。")
    return occurrences


def compile_plan(config_path=ROOT / "签到配置.json", first_day=None):
    state = load_state(STATE_DIR)
    if not state:
        raise ValueError("当前目录缺少可用的秒应登录会话，请先运行 python 秒应会话工具/miaoying_session.py recover。")
    settings = load_settings(config_path)
    job = settings.activities["class"]
    target = activity_id(job.activity)
    selection = _ATTENDANCE_ACTIVITY_QUERY.split("{", 1)[1].rsplit("}", 1)[0]
    selection = " ".join(selection.replace("$_id", "$activity").split())
    query = "query PlanBaseline($activity: String) { me { _id } " + selection + " }"
    with requests.Session() as http:
        api = AttendanceAPI(http, state["token"], state["account"], target)
        snapshot, _ = api._gql("PlanBaseline", "plan_baseline", query, {"activity": target})
    if (snapshot.get("me") or {}).get("_id") != state["account"]:
        raise ValueError("登录账号与已保存的课堂账号不一致。")
    config = snapshot.get("tongji")
    if not isinstance(config, dict) or config.get("_id") != target or config.get("isRemove") is not False:
        raise ValueError("当前课堂活动无法读取或已被删除。")

    fields, photo = prepare_form(config, job)
    identity = prepare_identity(config, job, fields)
    photo_index, = (i for i, field in enumerate(fields) if field["id"] == photo["id"])
    fields[photo_index]["value"] = PHOTO_MARKER
    serializer = OfflineFormSerializer(None, "", state["account"], target)
    serializer.submit_attendance(None, None, fields, None, identity=identity)
    payload = serializer.payload
    info_index, = (i for i, value in enumerate(payload["infoVal"]) if value == PHOTO_MARKER)
    payload["formVal"][photo_index]["value"] = ""
    payload["infoVal"][info_index] = ""

    occurrences = _build_occurrences(config, settings.timetable, target, state["account"], job, settings.venues, first_day)
    return {
        "version": 2,
        "activitySelection": selection,
        "activityRules": {k: v for k, v in config.items() if k not in VOLATILE},
        "payload": payload,
        "photoIndex": photo_index,
        "photoInfoIndex": info_index,
        "offsetMinutes": list(OFFSETS),
        "traceStages": True,
        "occurrences": occurrences,
    }


def compile_from_existing_plan(base_plan_path: Path, timetable_path: Path, first_day=None):
    """Offline recompile: reuse payload and activityRules from an existing plan.json with a new timetable."""
    base = json.loads(base_plan_path.read_text(encoding="utf-8-sig"))
    config = dict(base["activityRules"])
    config.setdefault("isRemove", False)
    config.setdefault("isClosed", False)
    target = base["payload"]["tongjiId"]
    account = base["payload"]["userId"]
    if config.get("needLocation") or config.get("needSubmitLocation") or config.get("locations"):
        raise ValueError("原活动需要定位字段，请使用完整配置编译（不带 --from-plan）。")
    occurrences = _build_occurrences(config, timetable_path, target, account, first_day=first_day)
    return {
        "version": 2,
        "activitySelection": base["activitySelection"],
        "activityRules": base["activityRules"],
        "payload": base["payload"],
        "photoIndex": base["photoIndex"],
        "photoInfoIndex": base["photoInfoIndex"],
        "offsetMinutes": list(OFFSETS),
        "traceStages": True,
        "occurrences": occurrences,
    }


def main():
    parser = argparse.ArgumentParser(description="将课表编译为无数据库版 CloudBase / GitHub Actions 签到计划。")
    parser.add_argument("--from", dest="first_day", type=date.fromisoformat, help="只编译该日期及之后的课程 (YYYY-MM-DD)。")
    parser.add_argument("--config", type=Path, default=ROOT / "签到配置.json", help="签到配置文件路径。")
    parser.add_argument("--from-plan", type=Path, help="离线复用已有 plan.json 的活动配置与表单，仅重新匹配新课表。")
    parser.add_argument("--timetable", type=Path, default=ROOT / "课表.json", help="配合 --from-plan 使用的新课表路径。")
    args = parser.parse_args()

    if args.from_plan:
        result = compile_from_existing_plan(args.from_plan, args.timetable, first_day=args.first_day)
    else:
        result = compile_plan(args.config, first_day=args.first_day)

    if PHOTO_SOURCE.stat().st_size != 285:
        raise SystemExit("function/black.jpg 文件大小异常，预期 285 字节。")

    target = ROOT / "function"
    write_json(target / "plan.json", result)
    bj_cron = cron_config(result["occurrences"], SHANGHAI)
    utc_cron = cron_config(result["occurrences"], timezone.utc)
    write_json(ROOT / "定时触发器-北京时间.json", bj_cron, readable=True)
    write_json(ROOT / "定时触发器-UTC.json", utc_cron, readable=True)
    print(json.dumps({
        "class_slots": len(result["occurrences"]),
        "first": result["occurrences"][0]["day"],
        "last": result["occurrences"][-1]["day"],
        "offsets": result["offsetMinutes"],
        "triggers_cst": len(bj_cron["triggers"]),
        "triggers_utc": len(utc_cron["triggers"]),
        "jpeg_bytes": 285,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()
