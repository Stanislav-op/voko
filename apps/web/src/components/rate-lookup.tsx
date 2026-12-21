import { useEffect, useMemo, useState } from 'react';
import { Link } from 'wouter';
import { api } from '../lib/api.ts';
import { countryName, formatRange } from '../lib/format.ts';

export interface PriceRange {
  minPriceMicrosPerMin: number;
  maxPriceMicrosPerMin: number;
}

export interface CountryRange extends PriceRange {
  country: string;
  /** The range from each country's numbers we call from. */
  from?: Array<PriceRange & { from: string }>;
}

export function useCountryRanges(): { countries: CountryRange[] | null; failed: boolean } {
  const [countries, setCountries] = useState<CountryRange[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api<{ countries: CountryRange[] }>('/api/rates/countries').then(
      (r) =>
        setCountries(
          r.countries.toSorted((a, b) => countryName(a.country).localeCompare(countryName(b.country))),
        ),
      () => setFailed(true),
    );
  }, []);
  return { countries, failed };
}

/** The visitor's country from the browser's languages ("en-GB": GB), else the US, else the first. */
export function defaultCountry(countries: readonly CountryRange[]): string | null {
  const known = new Set(countries.map((c) => c.country));
  for (const tag of navigator.languages.length ? navigator.languages : [navigator.language]) {
    try {
      const region = new Intl.Locale(tag).maximize().region;
      if (region && known.has(region)) return region;
    } catch {
      // Not a valid language tag.
    }
  }
  return known.has('US') ? 'US' : (countries[0]?.country ?? null);
}

export function RateLookup() {
  const { countries, failed } = useCountryRanges();
  const [chosen, setChosen] = useState<string | null>(null);
  const country = useMemo(() => {
    if (!countries?.length) return null;
    const wanted = chosen ?? defaultCountry(countries);
    return countries.find((c) => c.country === wanted) ?? null;
  }, [countries, chosen]);

  if (failed) return <p className="text-muted">Prices can’t be loaded right now.</p>;
  if (!countries) return <p className="text-muted">Loading prices…</p>;
  if (!country) return <p className="text-muted">No rates have been published yet.</p>;

  return (
    <div className="grid gap-3">
      <label className="grid gap-1.5 font-semibold">
        What does a call cost?
        <select
          className="field font-normal"
          value={country.country}
          onChange={(e) => setChosen(e.target.value)}
        >
          {countries.map((c) => (
            <option key={c.country} value={c.country}>
              {countryName(c.country)}
            </option>
          ))}
        </select>
      </label>
      <p className="figures text-[1.6rem] leading-tight font-bold">
        {formatRange(country.minPriceMicrosPerMin, country.maxPriceMicrosPerMin)}
      </p>
      <p className="text-[0.95rem] text-muted">
        Mobiles often cost more than landlines. <br />
        <Link href={`/rates?country=${country.country}`}>All rates for {countryName(country.country)}</Link>
      </p>
    </div>
  );
}
