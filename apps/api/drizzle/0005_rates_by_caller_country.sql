-- A price per caller-ID country: carriers charge some destinations by the caller's number.
ALTER TABLE "rates" ADD COLUMN "origin" varchar(2) DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "rates" DROP CONSTRAINT "rates_pkey";--> statement-breakpoint
ALTER TABLE "rates" ADD CONSTRAINT "rates_prefix_origin_pk" PRIMARY KEY("prefix","origin");--> statement-breakpoint
ALTER TABLE "rates" ADD CONSTRAINT "rates_origin_country" CHECK ("rates"."origin" ~ '^([A-Z]{2})?$');
