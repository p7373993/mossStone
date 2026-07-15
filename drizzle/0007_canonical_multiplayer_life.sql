DROP TRIGGER IF EXISTS `combat_events_increment_target_hurt_seq`;--> statement-breakpoint
CREATE TABLE `__new_room_slots` (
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
	`health` integer DEFAULT 10 NOT NULL,
	`life_seq` integer DEFAULT 0 NOT NULL,
	`death_cause` text,
	`self_damage_seq` integer DEFAULT 0 NOT NULL,
	`last_self_damage_action_id` text,
	`last_self_damage_life_seq` integer,
	`last_self_damage_amount` integer,
	`last_self_damage_cause` text,
	`last_respawn_action_id` text,
	`ack_revision` integer DEFAULT 0 NOT NULL,
	`pvp_enabled` integer DEFAULT false NOT NULL,
	`combat_ack_revision` integer DEFAULT 0 NOT NULL,
	`combat_delivered_revision` integer DEFAULT 0 NOT NULL,
	`combat_pose_trusted` integer DEFAULT false NOT NULL,
	`combat_vertical_velocity` real DEFAULT 0 NOT NULL,
	`combat_pose_updated_at_ms` integer DEFAULT 0 NOT NULL,
	`last_attack_at_ms` integer DEFAULT 0 NOT NULL,
	`last_attack_action_id` text,
	`last_attack_attacker_life_seq` integer,
	`last_attack_target_player_id` text,
	`last_attack_target_life_seq` integer,
	`attack_seq` integer DEFAULT 0 NOT NULL,
	`hurt_seq` integer DEFAULT 0 NOT NULL,
	`lease_until_ms` integer DEFAULT 0 NOT NULL,
	`updated_at_ms` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`room_id`, `slot`),
	FOREIGN KEY (`room_id`) REFERENCES `rooms`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "room_slots_slot_check" CHECK("__new_room_slots"."slot" BETWEEN 1 AND 10),
	CONSTRAINT "room_slots_health_check" CHECK("__new_room_slots"."health" BETWEEN 0 AND 10),
	CONSTRAINT "room_slots_life_seq_check" CHECK("__new_room_slots"."life_seq" >= 0),
	CONSTRAINT "room_slots_death_state_check" CHECK((
		"__new_room_slots"."health" = 0
			AND "__new_room_slots"."death_cause" IS NOT NULL
			AND "__new_room_slots"."death_cause" IN ('fall', 'void', 'exhaustion', 'danger', 'pvp')
		) OR (
			"__new_room_slots"."health" > 0 AND "__new_room_slots"."death_cause" IS NULL
		)),
	CONSTRAINT "room_slots_self_damage_seq_check" CHECK("__new_room_slots"."self_damage_seq" >= 0),
	CONSTRAINT "room_slots_last_attack_attacker_life_seq_check" CHECK(
		"__new_room_slots"."last_attack_attacker_life_seq" IS NULL
			OR "__new_room_slots"."last_attack_attacker_life_seq" >= 0
	),
	CONSTRAINT "room_slots_last_attack_target_life_seq_check" CHECK(
		"__new_room_slots"."last_attack_target_life_seq" IS NULL
			OR "__new_room_slots"."last_attack_target_life_seq" >= 0
	)
);--> statement-breakpoint
INSERT INTO `__new_room_slots` (
	`room_id`, `slot`, `player_id`, `token_hash`, `color`, `x`, `y`, `z`, `yaw`, `pitch`,
	`state_seq`, `health`, `life_seq`, `death_cause`, `self_damage_seq`,
	`last_self_damage_action_id`, `last_self_damage_life_seq`, `last_self_damage_amount`,
	`last_self_damage_cause`, `last_respawn_action_id`, `ack_revision`, `pvp_enabled`,
	`combat_ack_revision`, `combat_delivered_revision`, `combat_pose_trusted`,
	`combat_vertical_velocity`, `combat_pose_updated_at_ms`, `last_attack_at_ms`,
	`last_attack_action_id`, `last_attack_attacker_life_seq`,
	`last_attack_target_player_id`, `last_attack_target_life_seq`,
	`attack_seq`, `hurt_seq`, `lease_until_ms`, `updated_at_ms`
)
SELECT
	`room_id`, `slot`, `player_id`, `token_hash`, `color`, `x`, `y`, `z`, `yaw`, `pitch`,
	`state_seq`, 10, 0, NULL, 0, NULL, NULL, NULL, NULL, NULL, `ack_revision`, false,
	`combat_ack_revision`, `combat_delivered_revision`, false,
	`combat_vertical_velocity`, `combat_pose_updated_at_ms`, `last_attack_at_ms`,
	`last_attack_action_id`, NULL, NULL, NULL, `attack_seq`, `hurt_seq`, `lease_until_ms`, `updated_at_ms`
FROM `room_slots`;--> statement-breakpoint
DROP TABLE `room_slots`;--> statement-breakpoint
ALTER TABLE `__new_room_slots` RENAME TO `room_slots`;--> statement-breakpoint
CREATE UNIQUE INDEX `room_slots_token_hash_unique` ON `room_slots` (`token_hash`);--> statement-breakpoint
ALTER TABLE `world_events` ADD `life_seq` integer;--> statement-breakpoint
ALTER TABLE `combat_events` ADD `attack_seq` integer DEFAULT 0 NOT NULL
	CONSTRAINT "combat_events_attack_seq_check" CHECK(`attack_seq` >= 0);--> statement-breakpoint
ALTER TABLE `combat_events` ADD `attacker_life_seq` integer DEFAULT 0 NOT NULL
	CONSTRAINT "combat_events_attacker_life_seq_check" CHECK(`attacker_life_seq` >= 0);--> statement-breakpoint
ALTER TABLE `combat_events` ADD `target_life_seq` integer DEFAULT 0 NOT NULL
	CONSTRAINT "combat_events_target_life_seq_check" CHECK(`target_life_seq` >= 0);--> statement-breakpoint
ALTER TABLE `combat_events` ADD `health_before` integer DEFAULT 0 NOT NULL
	CONSTRAINT "combat_events_health_before_check" CHECK(`health_before` BETWEEN 0 AND 10);--> statement-breakpoint
ALTER TABLE `combat_events` ADD `health_after` integer DEFAULT 0 NOT NULL
	CONSTRAINT "combat_events_health_after_check" CHECK(`health_after` BETWEEN 0 AND 10)
	CONSTRAINT "combat_events_health_transition_check" CHECK(`health_after` <= `health_before`);--> statement-breakpoint
CREATE TRIGGER `combat_events_apply_authoritative_life`
AFTER INSERT ON `combat_events`
BEGIN
	UPDATE `room_slots`
	SET `health` = NEW.`health_after`,
		`life_seq` = `life_seq` + CASE WHEN NEW.`health_after` = 0 THEN 1 ELSE 0 END,
		`death_cause` = CASE WHEN NEW.`health_after` = 0 THEN 'pvp' ELSE NULL END,
		`pvp_enabled` = CASE WHEN NEW.`health_after` = 0 THEN false ELSE `pvp_enabled` END,
		`combat_pose_trusted` = CASE WHEN NEW.`health_after` = 0 THEN false ELSE `combat_pose_trusted` END,
		`combat_vertical_velocity` = CASE
			WHEN NEW.`health_after` = 0 THEN 0
			ELSE `combat_vertical_velocity`
		END,
		`hurt_seq` = `hurt_seq` + 1
	WHERE `room_id` = NEW.`room_id`
		AND `player_id` = NEW.`target_player_id`
		AND NEW.`attack_seq` > 0
		AND NEW.`health_before` > 0
		AND `life_seq` = NEW.`target_life_seq`
		AND `health` = NEW.`health_before`;

	UPDATE `room_slots`
	SET `attack_seq` = NEW.`attack_seq`,
		`last_attack_at_ms` = NEW.`created_at_ms`,
		`last_attack_action_id` = NEW.`action_id`,
		`last_attack_attacker_life_seq` = NEW.`attacker_life_seq`,
		`last_attack_target_player_id` = NEW.`target_player_id`,
		`last_attack_target_life_seq` = NEW.`target_life_seq`
	WHERE `room_id` = NEW.`room_id`
		AND `player_id` = NEW.`attacker_player_id`
		AND NEW.`attack_seq` > 0
		AND `life_seq` = NEW.`attacker_life_seq`
		AND `attack_seq` = NEW.`attack_seq` - 1;
END;
