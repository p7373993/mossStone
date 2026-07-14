CREATE TABLE `combat_events` (
	`revision` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`action_id` text NOT NULL,
	`room_id` text NOT NULL,
	`attacker_player_id` text NOT NULL,
	`target_player_id` text NOT NULL,
	`damage` integer NOT NULL,
	`created_at_ms` integer NOT NULL,
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "combat_events_damage_check" CHECK("combat_events"."damage" = 2)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `combat_events_action_id_unique` ON `combat_events` (`action_id`);--> statement-breakpoint
CREATE INDEX `combat_events_target_revision_idx` ON `combat_events` (`target_player_id`,`revision`);--> statement-breakpoint
CREATE INDEX `combat_events_room_created_at_idx` ON `combat_events` (`room_id`,`created_at_ms`);--> statement-breakpoint
ALTER TABLE `room_slots` ADD `pvp_enabled` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `room_slots` ADD `combat_ack_revision` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `room_slots` ADD `last_attack_at_ms` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `room_slots` ADD `last_attack_action_id` text;--> statement-breakpoint
ALTER TABLE `room_slots` ADD `attack_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `room_slots` ADD `hurt_seq` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TRIGGER `combat_events_increment_target_hurt_seq`
AFTER INSERT ON `combat_events`
BEGIN
	UPDATE `room_slots`
	SET `hurt_seq` = `hurt_seq` + 1
	WHERE `room_id` = NEW.`room_id`
		AND `player_id` = NEW.`target_player_id`
		AND `lease_until_ms` > NEW.`created_at_ms`;
END;
