// Rebuilds src/data/locations from the @countrystatecity/countries package, keeping names only.
//   npm pack @countrystatecity/countries@3.0.2 && tar xzf countrystatecity-countries-3.0.2.tgz
//   node scripts/generate-locations.mjs <unpacked>/package/dist/data
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const source = process.argv[2];
if (!source) throw new Error('Pass the path to the dataset (package/dist/data).');
const output = path.resolve(import.meta.dirname, '../src/data/locations');
const read = (...parts) => JSON.parse(readFileSync(path.join(...parts), 'utf8'));
const names = (list) => [...new Set(list.map((item) => item.name.trim()))].sort((a, b) => a.localeCompare(b, 'en'));

rmSync(path.join(output, 'states'), { recursive: true, force: true });
mkdirSync(path.join(output, 'states'), { recursive: true });
const folders = readdirSync(source);
const countries = read(source, 'countries.json');

for (const { iso2 } of countries) {
  const folder = folders.find((name) => name.endsWith(`-${iso2}`));
  const statesFile = folder && path.join(source, folder, 'states.json');
  const states = statesFile && existsSync(statesFile) ? read(statesFile) : [];
  const stateFolders = states.length ? readdirSync(path.join(source, folder)) : [];
  const cities = {};
  for (const state of states) {
    const stateFolder = stateFolders.find((name) => name.endsWith(`-${state.iso2}`));
    const file = stateFolder && path.join(source, folder, stateFolder, 'cities.json');
    // A few countries repeat a state name; their cities are listed together.
    (cities[state.name.trim()] ??= []).push(...(file && existsSync(file) ? read(file) : []));
  }
  const places = Object.fromEntries(names(states).map((name) => [name, names(cities[name])]));
  writeFileSync(path.join(output, 'states', `${iso2}.json`), `${JSON.stringify(places)}\n`);
}

const list = countries.map(({ name, iso2 }) => [name, iso2]).sort((a, b) => a[0].localeCompare(b[0], 'en'));
writeFileSync(path.join(output, 'countries.json'), `${JSON.stringify(list)}\n`);
console.log(`Wrote ${list.length} countries.`);
