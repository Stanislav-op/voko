import { useEffect, useState } from 'react';
import { useLocation, useSearch } from 'wouter';
import { PageTitle } from '../components/layout.tsx';
import { defaultCountry, useCountryRanges } from '../components/rate-lookup.tsx';
import { api } from '../lib/api.ts';
import { billingWords, countryName, perMinute } from '../lib/format.ts';

interface RateRow {
  prefix: string;
  description: string;
  priceMicrosPerMin: number;
  minSecs: number;
  incrementSecs: number;
}

export default function Rates() {
  const { countries, failed } = useCountryRanges();
  const search = useSearch();
  const [, navigate] = useLocation();
  const asked = new URLSearchParams(search).get('country')?.toUpperCase() ?? null;
  // Only a country from the list: text from a link is never shown on the page.
  const selected = asked && countries?.some((c) => c.country === asked) ? asked : null;
  const [rows, setRows] = useState<{ country: string; rates: RateRow[] } | null>(null);
  const country = selected ?? (countries ? defaultCountry(countries) : null);

  useEffect(() => {
    if (!country) return;
    let live = true;
    api<{ country: string; rates: RateRow[] }>(`/api/rates?country=${country}`).then(
      (result) => live && setRows(result),
      () => live && setRows({ country, rates: [] }),
    );
    return () => {
      live = false;
    };
  }, [country]);

  return (
    <>
      <PageTitle lead="Prices per minute in US dollars. You only pay for answered calls.">Rates</PageTitle>
      {failed ? <p className="text-muted">The rate card can’t be loaded right now.</p> : null}
      {countries && countries.length === 0 ? (
        <p className="text-muted">No rates have been published yet.</p>
      ) : null}
      {countries && country ? (
        <label className="grid max-w-sm gap-1.5">
          <span className="font-semibold">Country</span>
          <select
            className="field"
            value={country}
            onChange={(e) => navigate(`/rates?country=${e.target.value}`)}
          >
            {countries.map((c) => (
              <option key={c.country} value={c.country}>
                {countryName(c.country)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {rows && rows.country === country ? (
        <div className="panel mt-8 overflow-x-auto">
          <table className="figures w-full min-w-[34rem] border-collapse text-left">
            <caption className="sr-only">Rates for {countryName(rows.country)}</caption>
            <thead>
              <tr className="border-b border-line text-sm text-muted">
                <th scope="col" className="px-5 py-3 font-semibold">
                  Destination
                </th>
                <th scope="col" className="px-5 py-3 font-semibold">
                  Numbers starting
                </th>
                <th scope="col" className="px-5 py-3 text-right font-semibold">
                  Price
                </th>
                <th scope="col" className="px-5 py-3 font-semibold">
                  Billed
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.rates.map((rate) => (
                <tr key={rate.prefix} className="border-b border-line last:border-0">
                  <td className="px-5 py-3">{rate.description}</td>
                  <td className="px-5 py-3 text-muted">+{rate.prefix}</td>
                  <td className="px-5 py-3 text-right font-semibold">{perMinute(rate.priceMicrosPerMin)}</td>
                  <td className="px-5 py-3 text-muted">{billingWords(rate.minSecs, rate.incrementSecs)}</td>
                </tr>
              ))}
              {rows.rates.length === 0 ? (
                <tr>
                  <td colSpan={4} className="px-5 py-6 text-muted">
                    No destinations in {countryName(rows.country)} can be called right now.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="mt-6 max-w-2xl text-sm text-muted">
        Premium-rate, satellite, some high-fraud-risk and emergency numbers can’t be called. The dialer shows
        the price for a specific number before you call.
      </p>
    </>
  );
}
