CREATE TABLE `timeline_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`slot_id` text NOT NULL,
	`name` text NOT NULL,
	`note` text,
	`timeline_doc` text NOT NULL,
	`source_revision` integer NOT NULL,
	`actor_kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`slot_id`) REFERENCES `slots`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `timeline_snapshots_slot_created` ON `timeline_snapshots` (`slot_id`,`created_at`);