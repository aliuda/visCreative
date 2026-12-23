CREATE TABLE `timeline_comments` (
	`id` text PRIMARY KEY NOT NULL,
	`slot_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer,
	`body` text NOT NULL,
	`content_revision` integer NOT NULL,
	`resolved_at` integer,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`slot_id`) REFERENCES `slots`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `timeline_comments_slot_start` ON `timeline_comments` (`slot_id`,`start_ms`,`id`);--> statement-breakpoint
ALTER TABLE `timeline_proposals` ADD `comment_thread_ids` text DEFAULT '[]' NOT NULL;