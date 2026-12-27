CREATE TABLE `hand_overs` (
	`id` text PRIMARY KEY NOT NULL,
	`lead_session_id` text NOT NULL,
	`session_ids` text NOT NULL,
	`status` text NOT NULL,
	`end_reason` text,
	`limits` text NOT NULL,
	`refusals` text DEFAULT '[]' NOT NULL,
	`retries` integer DEFAULT 0 NOT NULL,
	`departed` text DEFAULT '{}' NOT NULL,
	`unstarted` text DEFAULT '[]' NOT NULL,
	`known_jobs` text DEFAULT '[]' NOT NULL,
	`start_seq` integer NOT NULL,
	`end_seq` integer,
	`started_at` integer NOT NULL,
	`ended_at` integer,
	FOREIGN KEY (`lead_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `hand_overs_one_open` ON `hand_overs` (`lead_session_id`) WHERE "hand_overs"."status" <> 'ended';--> statement-breakpoint
ALTER TABLE `delivery_bindings` ADD `shot` text;--> statement-breakpoint
ALTER TABLE `generation_jobs` ADD `batch_step` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `generation_jobs` ADD `hand_over_id` text REFERENCES hand_overs(id);--> statement-breakpoint
CREATE INDEX `generation_jobs_hand_over` ON `generation_jobs` (`hand_over_id`);--> statement-breakpoint
ALTER TABLE `media_tasks` ADD `hand_over_id` text REFERENCES hand_overs(id);--> statement-breakpoint
ALTER TABLE `messages` ADD `hand_over_id` text REFERENCES hand_overs(id);--> statement-breakpoint
ALTER TABLE `messages` ADD `author_sent` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` ADD `hand_over_id` text REFERENCES hand_overs(id);--> statement-breakpoint
ALTER TABLE `sessions` ADD `held` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- What the author typed before is a task from them, also when it is sent again
UPDATE `messages` SET `author_sent` = 1 WHERE `author_input` = 1;--> statement-breakpoint
-- The shot of requests that may still be bought twice, as long as the node is linked to it
UPDATE `delivery_bindings` SET `shot` = (SELECT `shot` FROM `nodes` WHERE `nodes`.`id` = `delivery_bindings`.`node_id`)
WHERE `job_id` IN (SELECT `id` FROM `generation_jobs` WHERE `status` IN ('queued', 'running', 'finalizing', 'unknown'));
