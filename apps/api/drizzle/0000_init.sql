CREATE TABLE "accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"lookup" "bytea" NOT NULL,
	"balance_micros" bigint DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"status_reason" text,
	"first_topup_at" timestamp with time zone,
	"last_card_topup_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "accounts_balance_non_negative" CHECK ("accounts"."balance_micros" >= 0),
	CONSTRAINT "accounts_status_valid" CHECK ("accounts"."status" in ('active', 'flagged', 'banned'))
);
--> statement-breakpoint
CREATE TABLE "app_meta" (
	"key" text PRIMARY KEY NOT NULL,
	"value" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "calls" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"status" text NOT NULL,
	"destination" text,
	"destination_hash" "bytea" NOT NULL,
	"country" varchar(2),
	"price_micros_per_min" bigint NOT NULL,
	"min_secs" integer NOT NULL,
	"increment_secs" integer NOT NULL,
	"max_duration_secs" integer NOT NULL,
	"reserved_micros" bigint DEFAULT 0 NOT NULL,
	"credential_id" text,
	"sip_username" text,
	"credential_deleted_at" timestamp with time zone,
	"a_leg_id" text,
	"b_leg_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"billed_secs" integer,
	"cost_micros" bigint,
	"hangup_cause" text,
	"hidden_at" timestamp with time zone,
	CONSTRAINT "calls_reserved_non_negative" CHECK ("calls"."reserved_micros" >= 0),
	CONSTRAINT "calls_status_valid" CHECK ("calls"."status" in ('connecting', 'dialing', 'answered', 'ending', 'completed', 'failed', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "ledger_entries" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "ledger_entries_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"account_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"balance_after_micros" bigint NOT NULL,
	"reference" text,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "ledger_amount_non_zero" CHECK ("ledger_entries"."amount_micros" <> 0 or "ledger_entries"."kind" = 'refund'),
	CONSTRAINT "ledger_balance_non_negative" CHECK ("ledger_entries"."balance_after_micros" >= 0),
	CONSTRAINT "ledger_kind_valid" CHECK ("ledger_entries"."kind" in ('topup', 'call_charge', 'admin_adjust', 'refund'))
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"account_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_id" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "payments_amount_positive" CHECK ("payments"."amount_micros" > 0)
);
--> statement-breakpoint
CREATE TABLE "rates" (
	"prefix" varchar(15) PRIMARY KEY NOT NULL,
	"description" text NOT NULL,
	"country" varchar(2),
	"cost_micros_per_min" bigint NOT NULL,
	"min_secs" integer,
	"increment_secs" integer,
	"imported_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rates_prefix_digits" CHECK ("rates"."prefix" ~ '^[0-9]{1,15}$'),
	CONSTRAINT "rates_cost_non_negative" CHECK ("rates"."cost_micros_per_min" >= 0),
	CONSTRAINT "rates_increments_positive" CHECK (coalesce("rates"."min_secs", 1) > 0 and coalesce("rates"."increment_secs", 1) > 0)
);
--> statement-breakpoint
CREATE TABLE "revenue_daily" (
	"day" date NOT NULL,
	"provider" text NOT NULL,
	"kind" text NOT NULL,
	"amount_micros" bigint NOT NULL,
	"count" integer NOT NULL,
	CONSTRAINT "revenue_daily_day_provider_kind_pk" PRIMARY KEY("day","provider","kind")
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"token_hash" "bytea" PRIMARY KEY NOT NULL,
	"account_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"provider" text NOT NULL,
	"event_id" text NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "webhook_events_provider_event_id_pk" PRIMARY KEY("provider","event_id")
);
--> statement-breakpoint
ALTER TABLE "calls" ADD CONSTRAINT "calls_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ledger_entries" ADD CONSTRAINT "ledger_entries_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_account_id_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "accounts_lookup_unique" ON "accounts" USING btree ("lookup");--> statement-breakpoint
CREATE INDEX "calls_account_created_idx" ON "calls" USING btree ("account_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "calls_a_leg_unique" ON "calls" USING btree ("a_leg_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calls_b_leg_unique" ON "calls" USING btree ("b_leg_id");--> statement-breakpoint
CREATE UNIQUE INDEX "calls_sip_username_unique" ON "calls" USING btree ("sip_username");--> statement-breakpoint
CREATE INDEX "ledger_account_created_idx" ON "ledger_entries" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_kind_reference_unique" ON "ledger_entries" USING btree ("kind","reference") WHERE "ledger_entries"."reference" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "payments_provider_external_unique" ON "payments" USING btree ("provider","external_id");--> statement-breakpoint
CREATE INDEX "payments_account_idx" ON "payments" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "rates_country_idx" ON "rates" USING btree ("country");--> statement-breakpoint
CREATE INDEX "sessions_account_idx" ON "sessions" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_idx" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "webhook_events_received_idx" ON "webhook_events" USING btree ("received_at");