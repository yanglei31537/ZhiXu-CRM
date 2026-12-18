ALTER TABLE "company_members" DROP CONSTRAINT IF EXISTS "company_members_role_check";--> statement-breakpoint
ALTER TABLE "company_members" ADD CONSTRAINT "company_members_role_check" CHECK ("role" IN ('owner','admin','maintainer','finance','warehouse','operator','auditor','viewer'));--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" DROP CONSTRAINT IF EXISTS "employee_permission_proposals_role_check";--> statement-breakpoint
ALTER TABLE "employee_permission_proposals" ADD CONSTRAINT "employee_permission_proposals_role_check" CHECK ("proposed_role" IS NULL OR "proposed_role" IN ('finance','warehouse','operator','auditor','viewer'));
