CREATE TABLE `memory_links` (
	`from_id` text NOT NULL,
	`to_id` text NOT NULL,
	`relation` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`from_id`, `to_id`, `relation`),
	FOREIGN KEY (`from_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`to_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "memory_links_distinct" CHECK("memory_links"."from_id" <> "memory_links"."to_id")
);
--> statement-breakpoint
CREATE INDEX `memory_links_to` ON `memory_links` (`to_id`);--> statement-breakpoint
CREATE TABLE `memory_run_changes` (
	`run_id` text NOT NULL,
	`group_id` text NOT NULL,
	`subject_kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`before` text,
	`after` text,
	`forgotten` integer DEFAULT false NOT NULL,
	PRIMARY KEY(`run_id`, `subject_kind`, `subject_id`),
	FOREIGN KEY (`run_id`) REFERENCES `memory_runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `memory_run_changes_group` ON `memory_run_changes` (`run_id`,`group_id`);--> statement-breakpoint
CREATE TABLE `memory_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`trigger` text NOT NULL,
	`scope` text NOT NULL,
	`turn_id` text,
	`budget` text NOT NULL,
	`started_at` integer NOT NULL,
	`accepted_at` integer,
	`reverted_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `memory_runs_started` ON `memory_runs` (`started_at`,`id`);--> statement-breakpoint
ALTER TABLE `memory_proposals` ADD `run_id` text REFERENCES memory_runs(id);--> statement-breakpoint
ALTER TABLE `memory_proposals` ADD `group` text;--> statement-breakpoint
ALTER TABLE `memory_state` ADD `session_id` text REFERENCES sessions(id);--> statement-breakpoint
ALTER TABLE `memory_state` ADD `auto_organize` text;