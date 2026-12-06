CREATE TABLE `memory_anchors` (
	`entry_id` text NOT NULL,
	`ordinal` integer NOT NULL,
	`role` text NOT NULL,
	`option_index` integer,
	`target_kind` text NOT NULL,
	`target_id` text NOT NULL,
	`pinned_revision` integer,
	`quote` text,
	`frozen` text NOT NULL,
	`stale_reason` text,
	PRIMARY KEY(`entry_id`, `ordinal`),
	FOREIGN KEY (`entry_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `memory_anchors_target` ON `memory_anchors` (`target_kind`,`target_id`);--> statement-breakpoint
CREATE TABLE `memory_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`statement` text NOT NULL,
	`rationale` text DEFAULT '' NOT NULL,
	`author_quote` text,
	`author_quote_source` text,
	`rejected_options` text DEFAULT '[]' NOT NULL,
	`scope_tags` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`stale_reason` text,
	`locked` integer DEFAULT false NOT NULL,
	`superseded_by` text,
	`origin` text NOT NULL,
	`proposed_by` text,
	`revision` integer DEFAULT 1 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`superseded_by`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `memory_entries_status` ON `memory_entries` (`status`,`kind`);--> statement-breakpoint
CREATE TABLE `memory_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`request_id` text NOT NULL,
	`session_id` text NOT NULL,
	`turn_id` text,
	`action` text NOT NULL,
	`target_entry_id` text,
	`base_revision` integer,
	`payload` text NOT NULL,
	`reason` text NOT NULL,
	`fingerprint` text NOT NULL,
	`endorsements` text DEFAULT '[]' NOT NULL,
	`status` text NOT NULL,
	`resolved_entry_id` text,
	`reject_reason` text,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`turn_id`) REFERENCES `turns`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`target_entry_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`resolved_entry_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `memory_proposals_status_created` ON `memory_proposals` (`status`,`created_at`,`id`);--> statement-breakpoint
CREATE INDEX `memory_proposals_session_status` ON `memory_proposals` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `memory_proposals_fingerprint` ON `memory_proposals` (`fingerprint`);--> statement-breakpoint
CREATE TABLE `memory_revisions` (
	`entry_id` text NOT NULL,
	`revision` integer NOT NULL,
	`snapshot` text NOT NULL,
	`operation_id` text NOT NULL,
	`actor_user_id` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`entry_id`, `revision`),
	FOREIGN KEY (`entry_id`) REFERENCES `memory_entries`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`operation_id`) REFERENCES `operations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `memory_state` (
	`id` integer PRIMARY KEY DEFAULT 1 NOT NULL,
	`confirmed_at` integer,
	CONSTRAINT "memory_state_singleton" CHECK("memory_state"."id" = 1)
);
--> statement-breakpoint
CREATE TABLE `memory_telemetry` (
	`subject_kind` text NOT NULL,
	`subject_id` text NOT NULL,
	`metric` text NOT NULL,
	`count` integer DEFAULT 0 NOT NULL,
	`total` integer DEFAULT 0 NOT NULL,
	`last_value` integer,
	`last_at` integer,
	`last_turn` integer,
	`detail` text,
	PRIMARY KEY(`subject_kind`, `subject_id`, `metric`)
);
--> statement-breakpoint
ALTER TABLE `messages` ADD `author_input` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `work_messages` ADD `author_input` integer DEFAULT false NOT NULL;