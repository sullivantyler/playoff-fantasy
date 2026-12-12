import { importSeason, currentSeason } from '../server/importer.js';
const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const seasons = args.filter((a) => /^\d{4}$/.test(a)).map(Number);
if (!seasons.length) seasons.push(currentSeason());
for (const s of seasons) await importSeason(s, { refresh });
