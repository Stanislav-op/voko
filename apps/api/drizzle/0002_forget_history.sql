-- Keep no history. The ledger goes (the balance stays on the account), calls and payments that are
-- over are deleted, and account dates keep the day only.
DROP TABLE "ledger_entries" CASCADE;--> statement-breakpoint
DROP FUNCTION IF EXISTS ledger_entries_append_only();--> statement-breakpoint
ALTER TABLE "accounts" ALTER COLUMN "created_at" SET DEFAULT date_trunc('day', now(), 'UTC');--> statement-breakpoint
ALTER TABLE "calls" DROP COLUMN "destination_hash";--> statement-breakpoint
ALTER TABLE "calls" DROP COLUMN "hidden_at";--> statement-breakpoint
DELETE FROM "calls" WHERE "status" IN ('completed', 'failed', 'cancelled');--> statement-breakpoint
UPDATE "calls" SET "destination" = NULL WHERE "b_leg_id" IS NOT NULL;--> statement-breakpoint
DELETE FROM "payments" WHERE "status" = 'settled' OR "created_at" < now() - interval '2 days';--> statement-breakpoint
UPDATE "accounts" SET
  "created_at" = date_trunc('day', "created_at", 'UTC'),
  "first_topup_at" = date_trunc('day', "first_topup_at", 'UTC'),
  "last_card_topup_at" = date_trunc('day', "last_card_topup_at", 'UTC');
