CREATE TABLE `media_transcripts` (
	`id` text PRIMARY KEY NOT NULL,
	`asset_version_id` text NOT NULL,
	`start_ms` integer NOT NULL,
	`end_ms` integer NOT NULL,
	`engine` text NOT NULL,
	`language_hint` text NOT NULL,
	`language` text,
	`truncated` integer NOT NULL,
	`transcript` text NOT NULL,
	`schema_version` integer NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`asset_version_id`) REFERENCES `asset_versions`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `media_transcripts_source` ON `media_transcripts` (`asset_version_id`,`engine`,`language_hint`,`start_ms`,`end_ms`);--> statement-breakpoint
CREATE INDEX `media_transcripts_range` ON `media_transcripts` (`asset_version_id`,`start_ms`,`end_ms`);