CREATE TABLE `room_slots` (
	`room_id` text NOT NULL,
	`slot` integer NOT NULL,
	`player_id` text,
	`token_hash` text,
	`color` text,
	`x` real DEFAULT 0 NOT NULL,
	`y` real DEFAULT 0 NOT NULL,
	`z` real DEFAULT 0 NOT NULL,
	`yaw` real DEFAULT 0 NOT NULL,
	`pitch` real DEFAULT 0 NOT NULL,
	`state_seq` integer DEFAULT 0 NOT NULL,
	`lease_until_ms` integer DEFAULT 0 NOT NULL,
	`updated_at_ms` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`room_id`, `slot`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "room_slots_slot_check" CHECK("room_slots"."slot" BETWEEN 1 AND 10)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `room_slots_token_hash_unique` ON `room_slots` (`token_hash`);--> statement-breakpoint
CREATE TABLE `rooms` (
	`id` text PRIMARY KEY NOT NULL,
	`seed` integer NOT NULL,
	`epoch_ms` integer NOT NULL,
	`max_players` integer NOT NULL,
	CONSTRAINT "rooms_max_players_check" CHECK("rooms"."max_players" = 10)
);
--> statement-breakpoint
CREATE TABLE `world_blocks` (
	`room_id` text NOT NULL,
	`x` integer NOT NULL,
	`y` integer NOT NULL,
	`z` integer NOT NULL,
	`block` integer NOT NULL,
	`revision` integer NOT NULL,
	`updated_by` text NOT NULL,
	`updated_at_ms` integer NOT NULL,
	PRIMARY KEY(`room_id`, `x`, `y`, `z`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `world_blocks_room_revision_idx` ON `world_blocks` (`room_id`,`revision`);--> statement-breakpoint
CREATE TABLE `world_events` (
	`revision` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`action_id` text NOT NULL,
	`room_id` text NOT NULL,
	`player_id` text NOT NULL,
	`x` integer NOT NULL,
	`y` integer NOT NULL,
	`z` integer NOT NULL,
	`previous_block` integer NOT NULL,
	`block` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `world_events_action_id_unique` ON `world_events` (`action_id`);--> statement-breakpoint
INSERT INTO `rooms` (`id`, `seed`, `epoch_ms`, `max_players`)
VALUES ('main', 1836020595, 0, 10);--> statement-breakpoint
INSERT INTO `room_slots` (`room_id`, `slot`)
VALUES
	('main', 1),
	('main', 2),
	('main', 3),
	('main', 4),
	('main', 5),
	('main', 6),
	('main', 7),
	('main', 8),
	('main', 9),
	('main', 10);
