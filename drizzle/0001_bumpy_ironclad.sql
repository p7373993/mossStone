ALTER TABLE `room_slots` ADD `ack_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX `world_events_room_created_at_idx` ON `world_events` (`room_id`,`created_at_ms`);