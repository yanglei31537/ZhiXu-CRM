ALTER TABLE "company_members" DROP CONSTRAINT IF EXISTS "company_members_role_check";--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_role_check" CHECK ("company_members"."role" IN ('owner','admin','maintainer','finance','operator','auditor','viewer'));
