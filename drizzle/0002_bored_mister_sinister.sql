ALTER TABLE `world_events` ADD `token_hash` text;--> statement-breakpoint
UPDATE `world_events` SET `token_hash` = (
	SELECT `token_hash` FROM `room_slots`
	WHERE `room_slots`.`room_id` = `world_events`.`room_id`
		AND `room_slots`.`player_id` = `world_events`.`player_id`
	LIMIT 1
) WHERE `token_hash` IS NULL;
