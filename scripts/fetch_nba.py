"""SimLab NBA feed: pulls nba.com public data files and writes JSON the app can use.

Outputs (all under data/):
  live/latest.json            today's games in the app's nba/live shape
  live/YYYY-MM-DD.json        same, kept per day
  box/<gameId>.json           full box score for each finished game (Layer 1 mirror going forward)
  injuries/latest.json        newest official injury report: url, time, raw text lines, parsed rows
  schedule/upcoming.json      next 4 game dates: [away, home, gameId, tipoff UTC]
  stats/<table>.json          stats.nba.com tables (team base/advanced, player base), every 6 hours if reachable
  meta.json                   when each part last refreshed and any errors
"""
import datetime as dt
import io
import json
import os
import re
import sys
from zoneinfo import ZoneInfo

import requests

ROOT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "data")
ET = ZoneInfo("America/New_York")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
HDRS = {"User-Agent": UA, "Accept": "application/json, text/plain, */*", "Accept-Language": "en-US,en;q=0.9",
        "Origin": "https://www.nba.com", "Referer": "https://www.nba.com/"}
STATS_HDRS = dict(HDRS, **{"x-nba-stats-origin": "stats", "x-nba-stats-token": "true", "Connection": "keep-alive"})
MIRROR = ("https://cdn.nba.com/static/json/", "https://nba-prod-us-east-1-mediaops-stats.s3.amazonaws.com/NBA/")
SCOREBOARD = "https://cdn.nba.com/static/json/liveData/scoreboard/todaysScoreboard_00.json"
BOX = "https://cdn.nba.com/static/json/liveData/boxscore/boxscore_{gid}.json"
INJ = "https://ak-static.cms.nba.com/referee/injury/Injury-Report_{d}_{t}.pdf"
STATUS = {1: "pre", 2: "live", 3: "final"}


def get(url, timeout=20, headers=None):
    """GET with browser headers; for cdn.nba.com, retry once on nba.com's S3 copy if refused."""
    try:
        r = requests.get(url, headers=headers or HDRS, timeout=timeout)
        r.raise_for_status()
        return r
    except requests.RequestException:
        if not url.startswith(MIRROR[0]):
            raise
        r = requests.get(url.replace(*MIRROR), headers=headers or HDRS, timeout=timeout)
        r.raise_for_status()
        return r


def write(rel, obj):
    path = os.path.join(ROOT, rel)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        json.dump(obj, f, separators=(",", ":"), sort_keys=True)


def minutes(iso):  # "PT34M12.00S" -> 34.2
    m = re.match(r"PT(\d+)M([\d.]+)S", iso or "")
    return round(int(m.group(1)) + float(m.group(2)) / 60, 1) if m else 0.0


def clock(iso):  # "PT05M12.00S" -> "05:12"
    m = re.match(r"PT(\d+)M(\d+)", iso or "")
    return f"{int(m.group(1)):02d}:{int(m.group(2)):02d}" if m else ""


def game_entry(g, box=None):
    a, h = g["awayTeam"], g["homeTeam"]
    q = [[p["score"] for p in a.get("periods", []) if p.get("score") is not None],
         [p["score"] for p in h.get("periods", []) if p.get("score") is not None]]
    e = {"status": STATUS.get(g.get("gameStatus"), "pre"), "period": g.get("period", 0),
         "clock": clock(g.get("gameClock")), "score": [a.get("score", 0), h.get("score", 0)],
         "q": q, "players": {}, "gameId": g["gameId"], "src": BOX.format(gid=g["gameId"])}
    if box:
        for side in ("awayTeam", "homeTeam"):
            for p in box["game"][side].get("players", []):
                s = p.get("statistics", {})
                if minutes(s.get("minutes")) > 0:
                    e["players"][str(p["personId"])] = [s.get("points", 0), s.get("reboundsTotal", 0),
                                                        s.get("assists", 0), s.get("threePointersMade", 0),
                                                        minutes(s.get("minutes"))]
    return e


def scores(meta):
    sb = get(SCOREBOARD).json()["scoreboard"]
    games = {}
    for g in sb["games"]:
        key = f'{g["awayTeam"]["teamTricode"]}@{g["homeTeam"]["teamTricode"]}'
        box = None
        if g.get("gameStatus", 1) >= 2:
            try:
                box = get(BOX.format(gid=g["gameId"])).json()
                if g["gameStatus"] == 3:
                    write(f'box/{g["gameId"]}.json', box)
            except Exception as ex:  # box not posted yet
                meta["errors"].append(f"box {key}: {ex}")
        games[key] = game_entry(g, box)
    doc = {"at": now_iso(), "gameDate": sb.get("gameDate"), "games": games}
    write("live/latest.json", doc)
    if sb.get("gameDate"):
        write(f'live/{sb["gameDate"]}.json', doc)
    meta["live"] = {"at": doc["at"], "games": len(games)}


SCHEDULE = "https://cdn.nba.com/static/json/staticData/scheduleLeagueV2.json"


def backfill(meta, cap=150):
    """Save the box score of every finished 2026-27 regular-season game not yet in data/box (cap per run)."""
    sched = get(SCHEDULE, timeout=40).json()["leagueSchedule"]
    os.makedirs(os.path.join(ROOT, "box"), exist_ok=True)
    have = set(os.path.splitext(f)[0] for f in os.listdir(os.path.join(ROOT, "box")) if f.endswith(".json"))
    todo = [g["gameId"] for d in sched["gameDates"] for g in d["games"]
            if g["gameId"].startswith("002") and g.get("gameStatus") == 3 and g["gameId"] not in have]
    done = 0
    for gid in todo[:cap]:
        try:
            write(f"box/{gid}.json", get(BOX.format(gid=gid)).json())
            done += 1
        except Exception as ex:
            meta["errors"].append(f"backfill {gid}: {ex}")
    meta["backfill"] = {"at": now_iso(), "saved": done, "left": max(len(todo) - done, 0), "season": sched.get("seasonYear")}
    # upcoming slate: the next 4 game dates (ET), for the cloud slate builder
    today = dt.datetime.now(ET).strftime("%Y-%m-%d")
    days = {}
    for d in sched["gameDates"]:
        for g in d["games"]:
            day = (g.get("gameDateEst") or "")[:10]
            if day >= today and g["gameId"][:3] in ("002", "006"):
                days.setdefault(day, []).append([g["awayTeam"]["teamTricode"], g["homeTeam"]["teamTricode"], g["gameId"], g.get("gameDateTimeUTC")])
    keep = dict(sorted(days.items())[:4])
    write("schedule/upcoming.json", {"at": now_iso(), "days": keep})
    meta["schedule"] = {"at": now_iso(), "next": list(keep)[:1], "games": sum(len(v) for v in keep.values())}


def injury_candidates(now_et):
    """Newest-first report times for today and yesterday, in both name styles nba.com has used."""
    t = now_et.replace(minute=(now_et.minute // 15) * 15, second=0, microsecond=0)
    for _ in range(4 * 30):  # look back up to 30 hours
        d = t.strftime("%Y-%m-%d")
        hh = t.strftime("%I")
        ap = t.strftime("%p")
        yield INJ.format(d=d, t=f"{hh}_{t.strftime('%M')}{ap}"), t
        if t.minute == 0:
            yield INJ.format(d=d, t=f"{hh}{ap}"), t
        t -= dt.timedelta(minutes=15)


TEAMS = {"Atlanta Hawks": "ATL", "Boston Celtics": "BOS", "Brooklyn Nets": "BKN", "Charlotte Hornets": "CHA",
         "Chicago Bulls": "CHI", "Cleveland Cavaliers": "CLE", "Dallas Mavericks": "DAL", "Denver Nuggets": "DEN",
         "Detroit Pistons": "DET", "Golden State Warriors": "GSW", "Houston Rockets": "HOU", "Indiana Pacers": "IND",
         "LA Clippers": "LAC", "Los Angeles Clippers": "LAC", "Los Angeles Lakers": "LAL", "Memphis Grizzlies": "MEM",
         "Miami Heat": "MIA", "Milwaukee Bucks": "MIL", "Minnesota Timberwolves": "MIN", "New Orleans Pelicans": "NOP",
         "New York Knicks": "NYK", "Oklahoma City Thunder": "OKC", "Orlando Magic": "ORL", "Philadelphia 76ers": "PHI",
         "Phoenix Suns": "PHX", "Portland Trail Blazers": "POR", "Sacramento Kings": "SAC", "San Antonio Spurs": "SAS",
         "Toronto Raptors": "TOR", "Utah Jazz": "UTA", "Washington Wizards": "WAS"}
# The PDF's text comes out with spaces stripped ("Furphy,Johnny", "IndianaPacers"), so match names without spaces.
ROW = re.compile(r"(?P<last>[A-Z][\w.'\-]*(?: [\w.'\-]+)*), ?(?P<first>[A-Z][\w.'\-]*(?: [\w.'\-]+)?)\s+"
                 r"(?P<status>Out|Doubtful|Questionable|Probable|Available)\b\s*(?P<reason>.*)$")
SUFFIX = re.compile(r"(?<=[a-z])(Jr\.|Sr\.|II|III|IV)$")


def injuries(meta):
    import pdfplumber
    for url, t in injury_candidates(dt.datetime.now(ET)):
        try:
            r = requests.get(url, headers=HDRS, timeout=15)
        except requests.RequestException:
            continue
        if r.status_code != 200 or not r.content.startswith(b"%PDF"):
            continue
        lines = []
        with pdfplumber.open(io.BytesIO(r.content)) as pdf:
            for page in pdf.pages:
                lines += [ln.strip() for ln in (page.extract_text() or "").splitlines() if ln.strip()]
        rows, team, day, game, pending = [], "", "", "", []
        for i, ln in enumerate(lines):
            dm = re.search(r"(\d\d)/(\d\d)/(\d{4})", ln)
            if dm:
                day = f"{dm.group(3)}-{dm.group(1)}-{dm.group(2)}"
            gm = re.search(r"\b([A-Z]{3})@([A-Z]{3})\b", ln)
            if gm:
                game = f"{day} {gm.group(0)}"
            for full, abbr in TEAMS.items():  # team name opens the first row of each team
                for form in (full, full.replace(" ", "")):
                    if form in ln:
                        team, ln = abbr, ln.split(form, 1)[1].strip()
                        break
                else:
                    continue
                break
            if "NOTYETSUBMITTED" in ln.replace(" ", "").upper():
                pending.append([team, game])
            m = ROW.search(ln)
            if m:
                last = SUFFIX.sub(r" \1", m.group("last"))
                reason = m.group("reason").strip()
                if not reason:  # long reasons wrap onto the line above and below
                    prev = lines[i - 1] if i else ""
                    nxt = lines[i + 1] if i + 1 < len(lines) else ""
                    reason = " ".join(x for x in (prev if prev.startswith(("Injury", "GLeague", "League")) else "",
                                                  nxt if not ROW.search(nxt) and "@" not in nxt else "") if x)
                rows.append([team, f"{m.group('first')} {last}", m.group("status"), reason, game])
        doc = {"report": f"Official NBA injury report, {t.strftime('%I:%M %p')} ET, {t.strftime('%Y-%m-%d')}",
               "source": url, "asof": t.strftime("%Y-%m-%d"), "at": now_iso(),
               "rows": rows, "not_submitted": pending, "lines": lines,
               "notes": "rows = [team, name, status, reason, 'YYYY-MM-DD AWAY@HOME']; not_submitted = [team, game]."}
        write("injuries/latest.json", doc)
        meta["injuries"] = {"at": doc["at"], "report": doc["report"], "rows": len(rows), "not_submitted": len(pending)}
        return
    meta["errors"].append("injuries: no report PDF found in the last 30 hours")


STATS = "https://stats.nba.com/stats/"
SEASON = "2026-27"
STATS_TABLES = {  # file name -> (endpoint, extra params)
    "team_base": ("leaguedashteamstats", {"MeasureType": "Base", "PerMode": "PerGame"}),
    "team_advanced": ("leaguedashteamstats", {"MeasureType": "Advanced", "PerMode": "PerGame"}),
    "team_advanced_last10": ("leaguedashteamstats", {"MeasureType": "Advanced", "PerMode": "PerGame", "LastNGames": "10"}),
    "player_base": ("leaguedashplayerstats", {"MeasureType": "Base", "PerMode": "PerGame"}),
    "player_base_last12": ("leaguedashplayerstats", {"MeasureType": "Base", "PerMode": "PerGame", "LastNGames": "12"}),
}
BASE_PARAMS = {"Season": SEASON, "SeasonType": "Regular Season", "LeagueID": "00", "LastNGames": "0", "Month": "0",
               "OpponentTeamID": "0", "PaceAdjust": "N", "PlusMinus": "N", "Rank": "N", "Period": "0",
               "PORound": "0", "TeamID": "0", "Outcome": "", "Location": "", "SeasonSegment": "", "DateFrom": "",
               "DateTo": "", "VsConference": "", "VsDivision": "", "GameSegment": "", "Conference": "",
               "Division": "", "ShotClockRange": "", "PlayerExperience": "", "PlayerPosition": "",
               "StarterBench": "", "TwoWay": "0", "GameScope": "", "College": "", "Country": "", "DraftYear": "",
               "DraftPick": "", "Height": "", "Weight": "", "ISTRound": ""}


def stats_scan(meta):
    """Pull key stats.nba.com tables into data/stats/. Runs at most every 6 hours; stats.nba.com often refuses cloud machines."""
    last = meta.get("stats", {}).get("at", "")
    if last and (dt.datetime.now(dt.timezone.utc) - dt.datetime.strptime(last, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=dt.timezone.utc)) < dt.timedelta(hours=6) and not os.environ.get("FORCE_STATS"):
        return
    got = []
    for name, (endpoint, extra) in STATS_TABLES.items():
        try:
            r = requests.get(STATS + endpoint, params=dict(BASE_PARAMS, **extra), headers=STATS_HDRS, timeout=30)
            r.raise_for_status()
            rs = r.json()["resultSets"][0]
            write(f"stats/{name}.json", {"at": now_iso(), "season": SEASON, "endpoint": endpoint, "params": extra,
                                          "headers": rs["headers"], "rows": rs["rowSet"]})
            got.append(name)
        except Exception as ex:
            meta["errors"].append(f"stats {name}: {str(ex)[:160]}")
            if not got:  # first table refused: stats.nba.com is blocking this machine, stop trying
                break
    if got:
        meta["stats"] = {"at": now_iso(), "tables": got}


def now_iso():
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def main():
    meta = {"at": now_iso(), "errors": []}
    old = os.path.join(ROOT, "meta.json")
    if os.path.exists(old):
        prev = json.load(open(old))
        meta.update({k: prev[k] for k in ("live", "injuries", "backfill", "stats", "schedule") if k in prev})
    for step in (scores, injuries, backfill, stats_scan):
        try:
            step(meta)
        except Exception as ex:
            meta["errors"].append(f"{step.__name__}: {ex}")
    write("meta.json", meta)
    print(json.dumps(meta, indent=1))
    return 0  # errors are recorded in data/meta.json; partial data still gets committed


if __name__ == "__main__":
    sys.exit(main())
