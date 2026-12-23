CREATE TABLE `media_shot_analyses` (
	`asset_version_id` text PRIMARY KEY NOT NULL,
	`schema_version` integer NOT NULL,
	`analysis` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`asset_version_id`) REFERENCES `asset_versions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `media_shot_labels` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_version_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`text` text NOT NULL,
	`edited_by` text NOT NULL,
	`session_id` text,
	`revision` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	FOREIGN KEY (`asset_version_id`) REFERENCES `asset_versions`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `media_shot_labels_version` ON `media_shot_labels` (`asset_version_id`,`start_ms`);