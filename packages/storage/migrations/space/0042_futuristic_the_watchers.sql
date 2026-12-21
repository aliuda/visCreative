CREATE TABLE `timeline_proposals` (
	`id` text PRIMARY KEY NOT NULL,
	`slot_id` text NOT NULL,
	`session_id` text NOT NULL,
	`base_revision` integer NOT NULL,
	`summary` text NOT NULL,
	`timeline_doc` text NOT NULL,
	`status` text NOT NULL,
	`created_at` integer NOT NULL,
	`resolved_at` integer,
	`operation_id` text,
	FOREIGN KEY (`slot_id`) REFERENCES `slots`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`operation_id`) REFERENCES `operations`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `timeline_proposals_slot_status` ON `timeline_proposals` (`slot_id`,`status`,`created_at`);--> statement-breakpoint
CREATE INDEX `timeline_proposals_session_status` ON `timeline_proposals` (`session_id`,`status`);--> statement-breakpoint
CREATE INDEX `slot_revisions_operation` ON `slot_revisions` (`operation_id`);
