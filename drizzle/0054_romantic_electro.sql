ALTER TABLE "oauth_codes" ADD COLUMN "scope" varchar(200);--> statement-breakpoint
ALTER TABLE "oauth_codes" ADD COLUMN "resource" varchar(2000);--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD COLUMN "scope" varchar(200);--> statement-breakpoint
ALTER TABLE "oauth_tokens" ADD COLUMN "resource" varchar(2000);