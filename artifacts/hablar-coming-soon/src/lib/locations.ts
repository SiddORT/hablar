import { useEffect, useState } from 'react';

/** Country, state and city names shipped with the app, each file fetched only when it is needed. */
type States = Record<string, string[]>;
type Countries = [name: string, iso2: string][];

const countryList = () => import('@/data/locations/countries.json').then((file) => file.default as unknown as Countries);
const stateFiles = import.meta.glob<States>('../data/locations/states/*.json', { import: 'default' });

export type Loaded<T> = { status: 'loading' | 'ready' | 'error'; data: T };

/** Loads again whenever the key changes; a failed load is retried by `retry`. */
function useLoaded<T>(key: string, load: () => Promise<T>, empty: T): Loaded<T> & { retry: () => void } {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<Loaded<T> & { key: string }>({ key, status: 'loading', data: empty });

  useEffect(() => {
    let current = true;
    setResult({ key, status: 'loading', data: empty });
    load().then(
      (data) => { if (current) setResult({ key, status: 'ready', data }); },
      () => { if (current) setResult({ key, status: 'error', data: empty }); },
    );
    return () => { current = false; };
  }, [key, attempt]);

  // Never hand out the previous country's places while the next ones are on their way.
  const state = result.key === key ? result : { status: 'loading' as const, data: empty };
  return { ...state, retry: () => { if (state.status === 'error') setAttempt((n) => n + 1); } };
}

export function useLocations(country: string) {
  const countries = useLoaded<Countries>('countries', countryList, []);
  const iso2 = countries.data.find(([name]) => name === country)?.[1];
  // A saved country that is not in the list simply has no states or cities.
  const states = useLoaded<States>(
    `${countries.status}:${iso2 ?? ''}`,
    () => {
      if (countries.status === 'error') return Promise.reject(new Error('countries'));
      if (countries.status === 'loading') return new Promise<States>(() => {});
      return stateFiles[`../data/locations/states/${iso2}.json`]?.() ?? Promise.resolve({});
    },
    {},
  );
  return {
    countries: countries.data.map(([name]) => name),
    countriesStatus: countries.status,
    states: states.data,
    statesStatus: states.status,
    retry: () => { countries.retry(); states.retry(); },
  };
}

const plain = (name: string) => name.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');

// India Post still uses some former or separate names.
const FORMER_NAMES: Record<string, string> = {
  orissa: 'odisha',
  pondicherry: 'puducherry',
  chattisgarh: 'chhattisgarh',
  uttaranchal: 'uttarakhand',
  nctofdelhi: 'delhi',
  dadraandnagarhaveli: 'dadraandnagarhavelianddamananddiu',
  damananddiu: 'dadraandnagarhavelianddamananddiu',
};

/** The listed spelling of an India Post name, or the name as given when the list has none. */
export function listedName(name: string, list: string[]) {
  const wanted = FORMER_NAMES[plain(name)] ?? plain(name);
  return list.find((item) => plain(item) === wanted) ?? name;
}
