// Fantasy scoring. Everything is configurable per league.
export const DEFAULT_SCORING = {
  pass_yd: 0.04, pass_td: 4, pass_int: -1, pass_2pt: 2,
  rush_yd: 0.1, rush_td: 6, rush_2pt: 2,
  rec: 1, rec_yd: 0.1, rec_td: 6, rec_2pt: 2,
  fum_lost: -2, st_td: 6, fum_rec_td: 6,
  fg_0_39: 3, fg_40_49: 4, fg_50_plus: 5, fg_miss: -1, xp: 1, xp_miss: -1,
  def_sack: 1, def_int: 2, def_fum_rec: 2, def_td: 6, def_safety: 2, def_blk: 2, def_st_td: 6,
  pa_0: 10, pa_1_6: 7, pa_7_13: 4, pa_14_20: 1, pa_21_27: 0, pa_28_34: -1, pa_35_plus: -4,
};

export const SCORING_LABELS = {
  pass_yd: 'Passing yard', pass_td: 'Passing TD', pass_int: 'Interception', pass_2pt: 'Passing 2-pt',
  rush_yd: 'Rushing yard', rush_td: 'Rushing TD', rush_2pt: 'Rushing 2-pt',
  rec: 'Reception (PPR)', rec_yd: 'Receiving yard', rec_td: 'Receiving TD', rec_2pt: 'Receiving 2-pt',
  fum_lost: 'Fumble lost', st_td: 'Special teams TD (player)', fum_rec_td: 'Fumble recovery TD',
  fg_0_39: 'FG 0-39', fg_40_49: 'FG 40-49', fg_50_plus: 'FG 50+', fg_miss: 'FG missed', xp: 'Extra point', xp_miss: 'XP missed',
  def_sack: 'DEF sack', def_int: 'DEF interception', def_fum_rec: 'DEF fumble recovery', def_td: 'DEF touchdown',
  def_safety: 'DEF safety', def_blk: 'DEF blocked kick', def_st_td: 'DEF/ST return TD',
  pa_0: 'Points allowed 0', pa_1_6: 'PA 1-6', pa_7_13: 'PA 7-13', pa_14_20: 'PA 14-20', pa_21_27: 'PA 21-27', pa_28_34: 'PA 28-34', pa_35_plus: 'PA 35+',
};

// Raw stat keys we keep from nflverse (everything else is dropped to keep the DB small).
export const PLAYER_KEYS = [
  'completions', 'attempts', 'passing_yards', 'passing_tds', 'passing_interceptions', 'passing_2pt_conversions',
  'carries', 'rushing_yards', 'rushing_tds', 'rushing_2pt_conversions',
  'receptions', 'targets', 'receiving_yards', 'receiving_tds', 'receiving_2pt_conversions',
  'sack_fumbles_lost', 'rushing_fumbles_lost', 'receiving_fumbles_lost', 'special_teams_tds', 'fumble_recovery_tds',
  'fg_made_0_19', 'fg_made_20_29', 'fg_made_30_39', 'fg_made_40_49', 'fg_made_50_59', 'fg_made_60_', 'fg_missed', 'fg_att', 'fg_made', 'pat_made', 'pat_att', 'pat_missed',
];

const n = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : 0);

function paPoints(pa, s) {
  if (pa === 0) return s.pa_0;
  if (pa <= 6) return s.pa_1_6;
  if (pa <= 13) return s.pa_7_13;
  if (pa <= 20) return s.pa_14_20;
  if (pa <= 27) return s.pa_21_27;
  if (pa <= 34) return s.pa_28_34;
  return s.pa_35_plus;
}

export function score(st, pos, scoring = DEFAULT_SCORING) {
  if (!st) return 0;
  const s = { ...DEFAULT_SCORING, ...scoring };
  let p = 0;
  if (pos === 'DEF') {
    p += n(st.def_sacks) * s.def_sack + n(st.def_interceptions) * s.def_int + n(st.fumble_recovery_opp) * s.def_fum_rec;
    p += n(st.def_tds) * s.def_td + n(st.special_teams_tds) * s.def_st_td + n(st.def_safeties) * s.def_safety + n(st.blk) * s.def_blk;
    if (st.pts_allowed != null) p += paPoints(n(st.pts_allowed), s);
    return Math.round(p * 100) / 100;
  }
  p += n(st.passing_yards) * s.pass_yd + n(st.passing_tds) * s.pass_td + n(st.passing_interceptions) * s.pass_int + n(st.passing_2pt_conversions) * s.pass_2pt;
  p += n(st.rushing_yards) * s.rush_yd + n(st.rushing_tds) * s.rush_td + n(st.rushing_2pt_conversions) * s.rush_2pt;
  p += n(st.receptions) * s.rec + n(st.receiving_yards) * s.rec_yd + n(st.receiving_tds) * s.rec_td + n(st.receiving_2pt_conversions) * s.rec_2pt;
  p += (n(st.sack_fumbles_lost) + n(st.rushing_fumbles_lost) + n(st.receiving_fumbles_lost)) * s.fum_lost;
  p += n(st.special_teams_tds) * s.st_td + n(st.fumble_recovery_tds) * s.fum_rec_td;
  p += (n(st.fg_made_0_19) + n(st.fg_made_20_29) + n(st.fg_made_30_39)) * s.fg_0_39 + n(st.fg_made_40_49) * s.fg_40_49 + (n(st.fg_made_50_59) + n(st.fg_made_60_)) * s.fg_50_plus;
  p += n(st.fg_missed) * s.fg_miss + n(st.pat_made) * s.xp + n(st.pat_missed) * s.xp_miss;
  return Math.round(p * 100) / 100;
}

// Compact human stat line, e.g. "24/35, 289 yds, 2 TD, 1 INT · 5 car 22 yds"
export function statLine(st, pos) {
  if (!st) return '';
  const out = [];
  const f = (k) => n(st[k]);
  if (pos === 'DEF') {
    out.push(`${f('pts_allowed')} PA`);
    if (f('def_sacks')) out.push(`${f('def_sacks')} sk`);
    if (f('def_interceptions')) out.push(`${f('def_interceptions')} int`);
    if (f('fumble_recovery_opp')) out.push(`${f('fumble_recovery_opp')} fr`);
    if (f('def_tds') + f('special_teams_tds')) out.push(`${f('def_tds') + f('special_teams_tds')} TD`);
    if (f('def_safeties')) out.push(`${f('def_safeties')} saf`);
    return out.join(', ');
  }
  if (f('attempts')) out.push(`${f('completions')}/${f('attempts')} ${f('passing_yards')}y ${f('passing_tds')}TD ${f('passing_interceptions')}INT`);
  if (f('carries')) out.push(`${f('carries')} car ${f('rushing_yards')}y${f('rushing_tds') ? ' ' + f('rushing_tds') + 'TD' : ''}`);
  if (f('targets') || f('receptions')) out.push(`${f('receptions')} rec ${f('receiving_yards')}y${f('receiving_tds') ? ' ' + f('receiving_tds') + 'TD' : ''}`);
  if (pos === 'K') {
    const fgm = f('fg_made');
    out.push(`${fgm}/${f('fg_att')} FG, ${f('pat_made')}/${f('pat_att')} XP`);
  }
  const fl = f('sack_fumbles_lost') + f('rushing_fumbles_lost') + f('receiving_fumbles_lost');
  if (fl) out.push(`${fl} FL`);
  return out.join(' · ');
}
