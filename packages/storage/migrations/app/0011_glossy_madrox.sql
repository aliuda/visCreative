CREATE TABLE `work_attachments` (
	`project_space_id` text NOT NULL,
	`work_space_id` text NOT NULL,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`project_space_id`, `work_space_id`),
	FOREIGN KEY (`project_space_id`) REFERENCES `spaces`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`work_space_id`) REFERENCES `spaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `work_attachments_work_idx` ON `work_attachments` (`work_space_id`);--> statement-breakpoint
CREATE TABLE `work_pin_index` (
	`project_space_id` text NOT NULL,
	`node_id` text NOT NULL,
	`work_space_id` text NOT NULL,
	`chapter_id` text NOT NULL,
	`chapter_revision` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`project_space_id`, `node_id`),
	FOREIGN KEY (`project_space_id`) REFERENCES `spaces`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `work_pin_index_chapter_idx` ON `work_pin_index` (`work_space_id`,`chapter_id`);