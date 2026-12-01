# SimLab NBA feed

Always-on data refresh for SimLab that doesn't need a desktop. A GitHub Action runs every 15 minutes (5 AM to 2 AM Central), pulls nba.com's public data files and commits JSON to data/.

| File | What it holds |
|---|---|
| data/live/latest.json | Today's games in SimLab's nba/live shape (status, period, clock, score, quarter scores, player lines [pts, reb, ast, fg3m, min]) |
| data/live/YYYY-MM-DD.json | The same, one file per day |
| data/box/<gameId>.json | Full box score for every finished 2026-27 regular-season game (backfilled 150 per run) |
| data/injuries/latest.json | Newest official injury report: source PDF, time, parsed rows [team, name, status, reason], raw lines |
| data/meta.json | When each part last refreshed, plus errors |

On-demand refresh: Actions tab → SimLab NBA feed → Run workflow.

Not included: stats.nba.com advanced tables (that server blocks cloud machines). GitHub's timer often runs 5–15 minutes late, so this is near-live, not play-by-play.
