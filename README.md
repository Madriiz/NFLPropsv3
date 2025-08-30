# NFL Props GitHub Pages — with SportsDataIO autofill

This repo hosts your **client-side NFL props UI** (index.html) and a **GitHub Action** that fetches data from **SportsDataIO** and commits `nfl_rosters.csv`. The page auto-loads that CSV on open.

## One-time setup

1. **Create a new GitHub repo** (private or public).
2. **Upload these files** from this pack:
   - `index.html` (the app)
   - `generate_csv.mjs` (Node 18+ script that writes `nfl_rosters.csv`)
   - `package.json`
   - `.github/workflows/update.csv.yml`
3. In your repo: **Settings → Secrets and variables → Actions → New repository secret**
   - Name: `SPORTSDATAIO_KEY`
   - Value: your SportsDataIO key
4. (Optional) Enable **GitHub Pages**:
   - **Settings → Pages → Build and deployment**
   - Source: *Deploy from a branch*
   - Branch: `main` (or default), **Folder: /** (root)
   - Save → your site will be `https://<user>.github.io/<repo>/`
5. Run the workflow once:
   - Go to **Actions** tab → click **Update NFL Rosters CSV** → **Run workflow**.
   - This creates/updates **`nfl_rosters.csv`** at the repo root.

## How it works

- The Action (daily cron + manual) writes `nfl_rosters.csv` to the repo.
- `index.html` auto-fetches `nfl_rosters.csv` on load and fills all 32 team rosters.
- You can still edit in the UI or import your own CSV/JSON; changes save to your browser.

### Endpoints used by the generator

- **Timeframes** (detect current season/week)
- **Depth Charts** (to pick starters: QB1, RB1, WR1, WR2, TE1)
- **TeamGameStatsByWeek** (plays + pass/rush split over last 4 weeks)
- **PlayerGameStatsByWeek** (targets/carries/attempts; rates and shares)

> Keep your API key **only** in GitHub Secrets. It never appears in the web page.

## Local test (optional)

If you want to run the generator locally (not required):
```bash
# Node 18+
echo "SPORTSDATAIO_KEY=YOUR_KEY" > .env
node generate_csv.mjs
# outputs nfl_rosters.csv in the current folder
```

Then drag `nfl_rosters.csv` into GitHub or use the UI’s **Import CSV** to preview.

## Troubleshooting

- If `nfl_rosters.csv` doesn’t load yet, the page will show a banner. Use **Reload CSV from repo** or wait for the Action to finish.
- If the Action fails, open the run logs (Actions tab). Common issues:
  - wrong / missing secret
  - plan does not include stats endpoints
  - rate limits
