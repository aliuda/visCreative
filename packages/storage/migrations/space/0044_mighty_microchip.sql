ALTER TABLE `nodes` ADD `source_work_id` text;--> statement-breakpoint
ALTER TABLE `nodes` ADD `source_chapter_id` text;--> statement-breakpoint
ALTER TABLE `nodes` ADD `source_revision` integer;--> statement-breakpoint
CREATE INDEX `nodes_source_chapter` ON `nodes` (`source_work_id`,`source_chapter_id`) WHERE "nodes"."source_work_id" IS NOT NULL;