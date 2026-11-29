ALTER TABLE `operations` ADD `actor_user_id` text;--> statement-breakpoint
ALTER TABLE `slot_revisions` ADD `actor_user_id` text;--> statement-breakpoint
ALTER TABLE `undo_entries` ADD `actor_user_id` text;