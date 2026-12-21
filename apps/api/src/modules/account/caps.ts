import type { CapRules } from '@app/shared';
import type { Config } from '../../config.ts';

/** The daily-cap settings, in the shape the shared rule (and the top-up page) uses. */
export const capRules = (config: Config): CapRules => ({
  cardMicros: config.CAP_CARD_USD,
  cardNewMicros: config.CAP_CARD_NEW_USD,
  newAccountDays: config.NEW_ACCOUNT_DAYS,
  cardRiskDays: config.CARD_RISK_DAYS,
});
