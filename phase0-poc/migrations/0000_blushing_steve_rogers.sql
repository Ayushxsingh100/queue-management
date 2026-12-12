CREATE TABLE `appointments` (
	`tenant_id` text NOT NULL,
	`branch_id` text NOT NULL,
	`id` text NOT NULL,
	`staff_id` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer NOT NULL,
	PRIMARY KEY(`tenant_id`, `id`),
	FOREIGN KEY (`tenant_id`,`branch_id`,`staff_id`) REFERENCES `staff`(`tenant_id`,`branch_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "appointment_interval" CHECK("appointments"."starts_at" < "appointments"."ends_at")
);
--> statement-breakpoint
CREATE INDEX `appointments_resource_time` ON `appointments` (`tenant_id`,`branch_id`,`staff_id`,`ends_at`);--> statement-breakpoint
CREATE TABLE `branches` (
	`tenant_id` text NOT NULL,
	`id` text NOT NULL,
	PRIMARY KEY(`tenant_id`, `id`),
	FOREIGN KEY (`tenant_id`) REFERENCES `businesses`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `businesses` (
	`id` text PRIMARY KEY NOT NULL
);
--> statement-breakpoint
CREATE TABLE `queue_entries` (
	`tenant_id` text NOT NULL,
	`branch_id` text NOT NULL,
	`lane_id` text NOT NULL,
	`request_id` text NOT NULL,
	`token` integer NOT NULL,
	PRIMARY KEY(`tenant_id`, `request_id`),
	FOREIGN KEY (`tenant_id`,`branch_id`,`lane_id`) REFERENCES `lanes`(`tenant_id`,`branch_id`,`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "positive_token" CHECK("queue_entries"."token" > 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `queue_lane_token` ON `queue_entries` (`tenant_id`,`branch_id`,`lane_id`,`token`);--> statement-breakpoint
CREATE TABLE `lanes` (
	`tenant_id` text NOT NULL,
	`branch_id` text NOT NULL,
	`id` text NOT NULL,
	`version` integer DEFAULT 0 NOT NULL,
	PRIMARY KEY(`tenant_id`, `branch_id`, `id`),
	FOREIGN KEY (`tenant_id`,`branch_id`) REFERENCES `branches`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `staff` (
	`tenant_id` text NOT NULL,
	`branch_id` text NOT NULL,
	`id` text NOT NULL,
	PRIMARY KEY(`tenant_id`, `branch_id`, `id`),
	FOREIGN KEY (`tenant_id`,`branch_id`) REFERENCES `branches`(`tenant_id`,`id`) ON UPDATE no action ON DELETE no action
);
