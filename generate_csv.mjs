// generate_csv.mjs
// Node 18+ required (built-in fetch). Produces nfl_rosters.csv compatible with the HTML app.
// Usage:
//   SPORTSDATAIO_KEY=xxxx node generate_csv.mjs
// Or: create a .env file (SPORTSDATAIO_KEY=xxxx) and run: node generate_csv.mjs
//
// What it does:
// - Fetches current NFL timeframe (season/week).
// - Pulls Depth Charts -> identifies QB1, RB1, WR1, WR2, TE1 for each team.
// - Pulls Player & Team Game Stats for a rolling window (default last 4 weeks) and aggregates.
// - Computes rates & shares by team, then writes ./nfl_rosters.csv
//
// Endpoints used (check your plan & docs if these differ):
//   Timeframes:                /v3/nfl/scores/json/Timeframes/current
//   Depth Charts:              /v3/nfl/scores/json/DepthCharts
//   TeamGameStatsByWeek:       /v3/nfl/stats/json/TeamGameStatsByWeek/{season}/{week}
//   PlayerGameStatsByWeek:     /v3/nfl/stats/json/PlayerGameStatsByWeek/{season}/{week}
//
// IMPORTANT: Do not expose your key in client-side code. Run this locally or in CI and commit the CSV.

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

// --- simple .env loader (no deps) ---
try {
  const envPath = path.resolve('.env');
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf-8').split(/\r?\n/);
    for (const line of lines) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
    }
  }
} catch (e) { /* ignore */ }

const API_KEY = process.env.SPORTSDATAIO_KEY;
if (!API_KEY) {
  console.error('ERROR: Set SPORTSDATAIO_KEY in your environment or .env file.');
  process.exit(1);
}

const TEAMS = ["ARI","ATL","BAL","BUF","CAR","CHI","CIN","CLE","DAL","DEN","DET","GB","HOU","IND","JAX","KC",
"LAC","LAR","LV","MIA","MIN","NE","NO","NYG","NYJ","PHI","PIT","SEA","SF","TB","TEN","WAS"];

// --- helpers ---
const sleep = (ms)=> new Promise(r=>setTimeout(r, ms));
async function api(url) {
  const res = await fetch(url, { headers: { 'Ocp-Apim-Subscription-Key': API_KEY } });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`HTTP ${res.status} for ${url}\n${text}`);
  }
  return res.json();
}
function round(x, p=3) { const f = 10**p; return Math.round((+x + Number.EPSILON)*f)/f; }
function sum(arr) { return arr.reduce((a,b)=>a+(+b||0),0); }

// --- fetch timeframe ---
async function getCurrentTimeframe() {
  const url = 'https://api.sportsdata.io/v3/nfl/scores/json/Timeframes/current';
  const j = await api(url);
  // Try to find CurrentSeason & CurrentWeek; some responses are arrays with flags.
  let season = null, week = null;
  if (Array.isArray(j)) {
    const current = j.find(x=> x?.HasStarted === false && x?.Type?.toLowerCase?.() !== 'offseason') || j.find(x=> x?.IsCurrent);
    // fallback: find object with CurrentSeason
    season = current?.Season || j.find(x=> x?.CurrentSeason)?.CurrentSeason || j[0]?.Season;
    week   = current?.Week   || j.find(x=> x?.CurrentWeek)?.CurrentWeek   || j[0]?.Week;
  } else {
    season = j.CurrentSeason ?? j.Season ?? null;
    week   = j.CurrentWeek ?? j.Week ?? null;
  }
  if (!season) throw new Error('Could not detect current season from Timeframes.');
  if (!week)   console.warn('Warning: current week not found in Timeframes; using 1.'), week = 1;
  return { season, week };
}

// --- fetch depth charts ---
async function getDepthCharts() {
  const url = 'https://api.sportsdata.io/v3/nfl/scores/json/DepthCharts';
  const j = await api(url);
  // Normalize to flat list of {Team, Position, DepthOrder, PlayerID, Name}
  const out = [];
  if (Array.isArray(j)) {
    for (const item of j) {
      // common shapes:
      // A) flattened entries
      if (item.Team && item.Position && (item.DepthOrder || item.Depth)) {
        out.push({
          Team: item.Team || item.TeamKey || item.TeamAbbr,
          Position: item.Position,
          DepthOrder: item.DepthOrder ?? item.Depth ?? 99,
          PlayerID: item.PlayerID ?? item.PlayerId ?? item.Player?.PlayerID ?? null,
          Name: item.Name || [item.FirstName, item.LastName].filter(Boolean).join(' ') || item.Player?.Name || 'Unknown',
        });
      }
      // B) nested entries such as item.PlayerDepthCharts = [...]
      if (item.PlayerDepthCharts && item.Team) {
        for (const p of item.PlayerDepthCharts) {
          out.push({
            Team: item.Team || item.TeamKey || item.TeamAbbr,
            Position: p.Position || p.DepthChartPosition,
            DepthOrder: p.DepthOrder ?? p.Depth ?? 99,
            PlayerID: p.PlayerID ?? p.PlayerId ?? p.Player?.PlayerID ?? null,
            Name: p.Name || [p.FirstName, p.LastName].filter(Boolean).join(' ') || p.Player?.Name || 'Unknown',
          });
        }
      }
    }
  }
  if (!out.length) {
    console.warn('DepthCharts response shape not recognized. Dumping a sample:');
    console.warn(JSON.stringify(j, null, 2).slice(0, 2000));
  }
  return out;
}

// --- fetch & aggregate last N weeks of Team/Player Game Stats ---
async function getWeeks(season, currentWeek, window = 4) {
  // last `window` completed weeks (exclude current if in-progress)
  const end = Math.max(1, (currentWeek || 1) - 1);
  const start = Math.max(1, end - window + 1);
  const weeks = [];
  for (let w = start; w <= end; w++) weeks.push(w);
  if (weeks.length === 0) weeks.push(1);
  return { season, weeks };
}

async function fetchTeamAgg(season, weeks) {
  // returns map team -> { passAtt, rushAtt, sacks, plays }
  const byTeam = {};
  for (const w of weeks) {
    const url = `https://api.sportsdata.io/v3/nfl/stats/json/TeamGameStatsByWeek/${season}/${w}`;
    const arr = await api(url);
    for (const g of arr) {
      const team = g.Team || g.TeamKey || g.TeamAbbr || g.ShortName || g.TeamID;
      if (!team) continue;
      const passAtt = +g.PassAttempts || +g.PassingAttempts || 0;
      const rushAtt = +g.RushingAttempts || +g.RushAttempts || 0;
      const sacks   = +g.Sacks || +g.QuarterbackSacks || 0; // may be defensive; conservative
      if (!byTeam[team]) byTeam[team] = { passAtt:0, rushAtt:0, sacks:0, games:0 };
      byTeam[team].passAtt += passAtt;
      byTeam[team].rushAtt += rushAtt;
      byTeam[team].sacks   += sacks;
      byTeam[team].games   += 1;
    }
    await sleep(150); // be nice to the API
  }
  const out = {};
  for (const [team, v] of Object.entries(byTeam)) {
    const plays = v.passAtt + v.rushAtt + v.sacks;
    out[team] = {
      passAtt: v.passAtt,
      rushAtt: v.rushAtt,
      plays,
      games: v.games,
      passRate: plays ? v.passAtt / plays : 0.6,
      rushRate: plays ? v.rushAtt / plays : 0.4,
    };
  }
  return out;
}

async function fetchPlayerAgg(season, weeks) {
  // returns array of player stat aggregates with team membership
  const byKey = new Map(); // key: PlayerID or Name+Team
  for (const w of weeks) {
    const url = `https://api.sportsdata.io/v3/nfl/stats/json/PlayerGameStatsByWeek/${season}/${w}`;
    const arr = await api(url);
    for (const p of arr) {
      const team = p.Team || p.TeamAbbr || p.TeamKey;
      const pid = p.PlayerID ?? p.PlayerId;
      const name = p.Name || `${p.FirstName ?? ''} ${p.LastName ?? ''}`.trim();
      const key = pid ? `id:${pid}` : `name:${name}|${team}`;
      const recTargets = +p.Targets || +p.ReceivingTargets || 0;
      const recYds = +p.ReceivingYards || 0;
      const recTD = +p.ReceivingTouchdowns || 0;
      const receptions = +p.Receptions || 0;

      const rushAtt = +p.RushingAttempts || 0;
      const rushYds = +p.RushingYards || 0;
      const rushTD  = +p.RushingTouchdowns || 0;

      const passAtt = +p.PassingAttempts || +p.PassAttempts || 0;
      const passYds = +p.PassingYards || 0;
      const passTD  = +p.PassingTouchdowns || 0;
      const comps   = +p.PassingCompletions || +p.Completions || 0;

      const pos = p.Position || p.FantasyPosition || '';
      const cur = byKey.get(key) || {
        PlayerID: pid, Name: name, Team: team, Position: pos,
        recTargets:0, recYds:0, recTD:0, receptions:0,
        rushAtt:0, rushYds:0, rushTD:0,
        passAtt:0, passYds:0, passTD:0, comps:0,
        games:0
      };
      cur.recTargets += recTargets;
      cur.recYds     += recYds;
      cur.recTD      += recTD;
      cur.receptions += receptions;
      cur.rushAtt    += rushAtt;
      cur.rushYds    += rushYds;
      cur.rushTD     += rushTD;
      cur.passAtt    += passAtt;
      cur.passYds    += passYds;
      cur.passTD     += passTD;
      cur.comps      += comps;
      cur.Position    = cur.Position || pos;
      cur.Team        = cur.Team || team;
      cur.games      += 1;
      byKey.set(key, cur);
    }
    await sleep(150);
  }
  return Array.from(byKey.values());
}

// --- compute shares & rates ---
function computeRates({ teamAgg, playerAgg }) {
  // Build per-team totals from players so we can compute target shares
  const totals = {};
  for (const p of playerAgg) {
    const t = p.Team;
    if (!t) continue;
    if (!totals[t]) totals[t] = { targets:0, rushAtt:0, passAtt:0 };
    totals[t].targets += p.recTargets;
    totals[t].rushAtt += p.rushAtt;
    totals[t].passAtt += p.passAtt;
  }
  // Enrich each player
  for (const p of playerAgg) {
    const t = p.Team;
    const T = totals[t] || { targets:0, rushAtt:0, passAtt:0 };
    p.ypt = p.recTargets ? p.recYds / p.recTargets : 0;
    p.ypc = p.rushAtt ? p.rushYds / p.rushAtt : 0;
    p.ypa = p.passAtt ? p.passYds / p.passAtt : 0;
    p.catch = p.recTargets ? p.receptions / p.recTargets : 0;
    p.comp  = p.passAtt ? p.comps / p.passAtt : 0;
    p.tdt = p.recTargets ? p.recTD / p.recTargets : 0;
    p.tdc = p.rushAtt ? p.rushTD / p.rushAtt : 0;
    p.tda = p.passAtt ? p.passTD / p.passAtt : 0;
    p.tgtShare  = T.targets ? p.recTargets / T.targets : 0;
    p.carryShare= T.rushAtt ? p.rushAtt / T.rushAtt : 0;
  }
  // Attach team pass/rush split & plays
  for (const [team, agg] of Object.entries(teamAgg)) {
    if (!totals[team]) totals[team] = { targets:0, rushAtt:0, passAtt:0 };
    totals[team].plays = agg.plays;
    totals[team].passRate = agg.passRate;
    totals[team].rushRate = agg.rushRate;
  }
  return { playerAgg, totals };
}

// --- pick starters from depth chart ---
function pickStarters(depth) {
  // depth: array of {Team, Position, DepthOrder, PlayerID, Name}
  const map = {}; // team -> { QB:[...], RB:[...], WR:[...], TE:[...] }
  for (const d of depth) {
    const team = d.Team;
    const pos = (d.Position || '').toUpperCase();
    const order = +d.DepthOrder || 99;
    if (!TEAMS.includes(team)) continue;
    if (!['QB','RB','WR','TE'].includes(pos)) continue;
    if (!map[team]) map[team] = { QB:[], RB:[], WR:[], TE:[] };
    map[team][pos].push({ ...d, DepthOrder: order });
  }
  // sort by depth order
  for (const t of Object.keys(map)) {
    for (const pos of ['QB','RB','WR','TE']) {
      map[t][pos].sort((a,b)=> (a.DepthOrder - b.DepthOrder));
    }
  }
  // choose QB1, RB1, WR1, WR2, TE1
  const wanted = {};
  for (const team of TEAMS) {
    const o = map[team] || { QB:[], RB:[], WR:[], TE:[] };
    wanted[team] = {
      QB1: o.QB[0] || null,
      RB1: o.RB[0] || null,
      WR1: o.WR[0] || null,
      WR2: o.WR[1] || null,
      TE1: o.TE[0] || null,
    };
  }
  return wanted;
}

// --- join stats to starters and compose CSV rows ---
function toCSV({ starters, players, totals }) {
  // header
  const rows = [[
    "team","pos","name","plays","pass_rate","rush_rate","share","ypt","ypc","ypa","catch","comp","tdt","tdc","tda","opp","pace","inj","wx"
  ]];

  function findPlayer(d) {
    if (!d) return null;
    const pid = d.PlayerID;
    const name = d.Name;
    const team = d.Team;
    // match on PlayerID when possible, else by (name, team) case-insensitive
    return players.find(p => (pid && p.PlayerID === pid) ||
                             (p.Name?.toLowerCase() === (name||'').toLowerCase() && p.Team === team));
  }

  for (const team of TEAMS) {
    const s = starters[team];
    const teamAgg = totals[team] || { plays: 65, passRate: 0.6, rushRate: 0.4 };

    const emit = (posLabel, d, kind) => {
      const p = findPlayer(d) || {};
      let share=0,ypt=0,ypc=0,ypa=0,catchRt=0,comp=0,tdt=0,tdc=0,tda=0;
      if (kind==='WR' || kind==='TE') {
        share = p.tgtShare || 0;
        ypt = p.ypt || 0;
        catchRt = p.catch || 0;
        tdt = p.tdt || 0;
      } else if (kind==='RB') {
        share = p.carryShare || 0;
        ypc = p.ypc || 0;
        tdc = p.tdc || 0;
      } else if (kind==='QB') {
        ypa = p.ypa || 0;
        comp = p.comp || 0;
        tda = p.tda || 0;
      }
      rows.push([
        team, kind, (d?.Name || `(${team} ${posLabel})`),
        round(teamAgg.plays || 65, 3),
        round(teamAgg.passRate || 0.6, 4),
        round(teamAgg.rushRate || 0.4, 4),
        round(share, 4),
        round(ypt, 3),
        round(ypc, 3),
        round(ypa, 3),
        round(catchRt, 4),
        round(comp, 4),
        round(tdt, 4),
        round(tdc, 4),
        round(tda, 4),
        1.00, 1.00, 1.00, 1.00 // opp, pace, inj, wx defaults
      ]);
    };

    emit('QB1', s.QB1, 'QB');
    emit('RB1', s.RB1, 'RB');
    emit('WR1', s.WR1, 'WR');
    emit('WR2', s.WR2, 'WR');
    emit('TE1', s.TE1, 'TE');
  }

  return rows.map(r=> r.map(v=> String(v).includes(',') ? `"${String(v).replaceAll('"','""')}"` : String(v)).join(',')).join('\n');
}

// --- main ---
(async function main() {
  try {
    const { season, week } = await getCurrentTimeframe();
    console.log(`Season=${season} Week=${week}`);

    const depth = await getDepthCharts();
    console.log(`Depth chart rows: ${depth.length}`);
    const starters = pickStarters(depth);

    const { weeks } = await getWeeks(season, week, 4);
    console.log(`Aggregating weeks: [${weeks.join(', ')}]`);

    const teamAgg = await fetchTeamAgg(season, weeks);
    const playerAgg = await fetchPlayerAgg(season, weeks);
    const { totals, playerAgg: players } = computeRates({ teamAgg, playerAgg });

    const csv = toCSV({ starters, players, totals });
    fs.writeFileSync('nfl_rosters.csv', csv);
    console.log('Wrote nfl_rosters.csv');

  } catch (err) {
    console.error('Failed:', err.message);
    process.exit(1);
  }
})();