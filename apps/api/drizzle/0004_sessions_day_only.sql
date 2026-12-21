-- Logins keep only the day they expire, never when they were made.
ALTER TABLE "sessions" DROP COLUMN "created_at";--> statement-breakpoint
UPDATE "sessions" SET "expires_at" = date_trunc('day', "expires_at", 'UTC') + interval '1 day';
