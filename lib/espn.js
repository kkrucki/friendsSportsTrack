// ESPN helpers shared by scripts/update.mjs (Node) and index.html (browser).

export const LEAGUES = { nba: "basketball/nba", nfl: "football/nfl" };

export const etDate = (d) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(d); // YYYY-MM-DD
export const addDays = (iso, n) => new Date(Date.parse(iso + "T12:00:00Z") + n * 86400000).toISOString().slice(0, 10);

export async function getJson(url, init) {
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`${url} responded ${res.status}`);
  return res.json();
}

// NBA Cup round of a game ("group", "qf", "sf", "final"), or null for a regular game.
// ESPN marks Cup games with a note like "NBA Cup - Quarterfinals"; the final has type "CC".
function cupRound(comp) {
  const note = comp.notes?.map((n) => n.headline ?? "").find((h) => h.startsWith("NBA Cup"));
  if (comp.type?.abbreviation === "CC" || /Championship/.test(note)) return "final";
  if (!note) return null;
  if (/Semifinal/.test(note)) return "sf";
  if (/Quarterfinal/.test(note)) return "qf";
  return "group";
}

// Completed regular-season games from fromDay through toDay (inclusive, ET dates), one request per day.
export async function fetchGames(path, fromDay, toDay, init) {
  const games = [];
  for (let day = fromDay; day <= toDay; day = addDays(day, 1)) {
    const board = await getJson(`https://site.api.espn.com/apis/site/v2/sports/${path}/scoreboard?dates=${day.replaceAll("-", "")}`, init);
    for (const event of board.events) {
      const comp = event.competitions[0];
      if (event.season?.type !== 2 || !comp.status.type.completed) continue;
      const cup = cupRound(comp);
      const detail = comp.status.type.shortDetail; // "Final", "Final/OT", ...
      games.push({
        id: event.id,
        date: day,
        teams: comp.competitors.map((c) => c.team.displayName),
        scores: comp.competitors.map((c) => Number(c.score)),
        home: comp.competitors.find((c) => c.homeAway === "home")?.team.displayName,
        winner: comp.competitors.find((c) => c.winner)?.team.displayName ?? null, // null = tie
        ...(event.week?.number && { week: event.week.number }), // NFL only
        ...(cup && { cup }),
        ...(detail && detail !== "Final" && { detail }),
      });
    }
  }
  return games;
}

export function mergeGames(existing, fresh) {
  const byId = new Map(existing.map((g) => [g.id, g]));
  for (const g of fresh) byId.set(g.id, g);
  return [...byId.values()].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

// A win is worth 1 point, NBA Cup group games included; NBA Cup knockout wins (QF, SF, final) are worth 2.
export const CUP_POINTS = { group: 1, qf: 2, sf: 2, final: 2 };
export const pointsFor = (game, team) => (game.winner === team ? (CUP_POINTS[game.cup] ?? 1) : 0);

// The Cup final earns points but, as in the NBA standings, isn't part of W–L records.
export const countsInRecord = (game) => game.cup !== "final";

// Holiday wins get a badge next to the team: 🦃 for an NFL Thanksgiving win, 🎅 for a Christmas Day win.
export const HOLIDAYS = {
  thanksgiving: { emoji: "🦃", label: "Thanksgiving win" },
  christmas: { emoji: "🎅", label: "Christmas Day win" },
};

// US Thanksgiving (YYYY-MM-DD): the fourth Thursday of November.
function thanksgiving(year) {
  const nov1 = new Date(Date.UTC(year, 10, 1)).getUTCDay();
  return `${year}-11-${String(22 + ((11 - nov1) % 7)).padStart(2, "0")}`;
}

// The HOLIDAYS key for a game's date, or null. Only NFL games (the ones with a week) count on Thanksgiving.
export function holidayOf(game) {
  if (game.date.endsWith("-12-25")) return "christmas";
  if (game.week && game.date === thanksgiving(Number(game.date.slice(0, 4)))) return "thanksgiving";
  return null;
}

// Winning an NBA Cup group is worth a bonus point.
export const GROUP_WIN_POINTS = 1;

// Winners of finished NBA Cup groups: [{ team, game }], where game is the group's last game (the bonus
// lands on that game's day). ESPN doesn't name the groups, but each group is a set of five teams that
// all play each other once, so a group is a cluster of teams linked by group games. A group is finished
// once every pair in it has played. Ties follow the NBA's order: head-to-head among the tied teams,
// then group point differential, then group points scored. A tie that survives all of those (the NBA
// then uses last season's record, then a drawing) awards no bonus.
export function cupGroupWinners(games) {
  const played = games.filter((g) => g.cup === "group" && g.winner);
  const parent = {};
  const root = (t) => (parent[t] === t ? t : (parent[t] = root(parent[t])));
  for (const g of played) {
    for (const t of g.teams) parent[t] ??= t;
    parent[root(g.teams[0])] = root(g.teams[1]);
  }
  const clusters = new Map();
  for (const g of played) clusters.set(root(g.teams[0]), [...(clusters.get(root(g.teams[0])) ?? []), g]);

  const winners = [];
  for (const groupGames of clusters.values()) {
    const teams = [...new Set(groupGames.flatMap((g) => g.teams))];
    if (teams.length < 2 || groupGames.length < (teams.length * (teams.length - 1)) / 2) continue; // not finished
    const stat = (t, among) => {
      let wins = 0, diff = 0, scored = 0;
      for (const g of groupGames) {
        const i = g.teams.indexOf(t);
        if (i < 0) continue;
        if (among && !among.includes(g.teams[1 - i])) continue;
        if (g.winner === t) wins++;
        diff += g.scores[i] - g.scores[1 - i];
        scored += g.scores[i];
      }
      return { wins, diff, scored };
    };
    const best = (cands, key, among) => {
      const top = Math.max(...cands.map((t) => stat(t, among)[key]));
      return cands.filter((t) => stat(t, among)[key] === top);
    };
    let cands = best(teams, "wins");
    // Head-to-head among the tied teams; when it narrows the tie, apply it again to the teams still tied.
    while (cands.length > 1) {
      const next = best(cands, "wins", cands);
      if (next.length === cands.length) break;
      cands = next;
    }
    if (cands.length > 1) cands = best(cands, "diff");
    if (cands.length > 1) cands = best(cands, "scored");
    if (cands.length === 1) winners.push({ team: cands[0], game: groupGames.reduce((a, b) => (b.date > a.date ? b : a)) });
  }
  return winners;
}

export function recordsFromGames(games) {
  const records = {};
  // groupTitles: Cup groups won (0 or 1); qfWins/sfWins/finalWins: Cup knockout wins by round.
  const blank = () => ({ wins: 0, losses: 0, ties: 0, cupWins: 0, groupTitles: 0, qfWins: 0, sfWins: 0, finalWins: 0, points: 0, holidayWins: [] });
  for (const g of games) {
    for (const team of g.teams) {
      const r = (records[team] ??= blank());
      if (countsInRecord(g)) r[g.winner === null ? "ties" : g.winner === team ? "wins" : "losses"]++;
      if (g.cup && g.winner === team) r.cupWins++;
      if (g.cup && g.cup !== "group" && g.winner === team) r[`${g.cup}Wins`]++;
      if (g.cup === "final" && g.winner === team) r.cupChampion = true;
      if (g.winner === team && holidayOf(g)) r.holidayWins.push(holidayOf(g));
      r.points += pointsFor(g, team);
    }
  }
  for (const { team } of cupGroupWinners(games)) {
    const r = (records[team] ??= blank());
    r.groupTitles++;
    r.points += GROUP_WIN_POINTS;
  }
  return records;
}
