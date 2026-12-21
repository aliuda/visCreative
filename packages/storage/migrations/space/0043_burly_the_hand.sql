CREATE TABLE `chapters` (
	`node_id` text PRIMARY KEY NOT NULL,
	`position` integer NOT NULL,
	`status` text DEFAULT 'draft' NOT NULL,
	`target_words` integer,
	`published_revision` integer,
	`published_title` text,
	`published_at` integer,
	`revision` integer DEFAULT 1 NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`node_id`) REFERENCES `nodes`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `chapters_position` ON `chapters` (`position`);