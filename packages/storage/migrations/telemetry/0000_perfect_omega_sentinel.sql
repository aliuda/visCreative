CREATE TABLE `telemetry_flags` (
	`key` text PRIMARY KEY NOT NULL,
	`first_day` text NOT NULL,
	`exposure_event_id` text NOT NULL,
	`exposure` text NOT NULL,
	`affected` integer NOT NULL,
	`block` integer NOT NULL,
	`attempts` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `telemetry_flags_exposure` ON `telemetry_flags` (`exposure_event_id`);--> statement-breakpoint
CREATE TABLE `telemetry_gates` (
	`seq` integer NOT NULL,
	`key` text NOT NULL,
	`field` text NOT NULL,
	PRIMARY KEY(`seq`, `key`)
);
--> statement-breakpoint
CREATE INDEX `telemetry_gates_key` ON `telemetry_gates` (`key`);--> statement-breakpoint
CREATE TABLE `telemetry_ledger` (
	`op_id` text PRIMARY KEY NOT NULL,
	`generation` integer NOT NULL,
	`operation` text NOT NULL,
	`started_at` integer NOT NULL,
	`held` text,
	`held_until` integer
);
--> statement-breakpoint
CREATE INDEX `telemetry_ledger_started` ON `telemetry_ledger` (`started_at`);--> statement-breakpoint
CREATE TABLE `telemetry_meta` (
	`key` text PRIMARY KEY NOT NULL,
	`value` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `telemetry_outbox` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`event_id` text NOT NULL,
	`generation` integer NOT NULL,
	`created_at` integer NOT NULL,
	`flagged` integer NOT NULL,
	`bytes` integer NOT NULL,
	`payload` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `telemetry_outbox_event_id_unique` ON `telemetry_outbox` (`event_id`);--> statement-breakpoint
CREATE INDEX `telemetry_outbox_evict` ON `telemetry_outbox` (`flagged`,`seq`,`bytes`);