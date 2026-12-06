CREATE TABLE `series_memory_entries` (
	`id` text PRIMARY KEY NOT NULL,
	`kind` text NOT NULL,
	`created_at` integer NOT NULL,
	`deleted_at` integer
);
--> statement-breakpoint
CREATE TABLE `series_memory_publish_requests` (
	`request_id` text PRIMARY KEY NOT NULL,
	`fingerprint` text NOT NULL,
	`series_memory_id` text NOT NULL,
	`revision` integer NOT NULL,
	FOREIGN KEY (`series_memory_id`) REFERENCES `series_memory_entries`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `series_memory_revisions` (
	`series_memory_id` text NOT NULL,
	`revision` integer NOT NULL,
	`kind` text NOT NULL,
	`title` text NOT NULL,
	`statement` text NOT NULL,
	`rationale` text NOT NULL,
	`author_quote` text,
	`rejected_options` text NOT NULL,
	`scope_tags` text NOT NULL,
	`published_at` integer NOT NULL,
	`published_from_space_id` text,
	PRIMARY KEY(`series_memory_id`, `revision`),
	FOREIGN KEY (`series_memory_id`) REFERENCES `series_memory_entries`(`id`) ON UPDATE no action ON DELETE no action
);
