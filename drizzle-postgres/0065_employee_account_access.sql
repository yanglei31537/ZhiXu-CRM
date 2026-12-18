ALTER TABLE company_members ADD COLUMN access_policy jsonb;
--> statement-breakpoint
ALTER TABLE users ADD COLUMN temporary_password_expires_at timestamp with time zone;
--> statement-breakpoint
CREATE TABLE employee_account_invitations (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  employee_id integer NOT NULL REFERENCES employees(id),
  user_id integer NOT NULL REFERENCES users(id),
  recipient text NOT NULL,
  credential_encrypted text NOT NULL,
  expires_at timestamp with time zone NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sending','sent','failed','unknown','expired')),
  message_id text,
  error_message text,
  created_by integer NOT NULL REFERENCES users(id),
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  attempted_at timestamp with time zone,
  attempt_token text,
  UNIQUE(company_id, employee_id),
  CONSTRAINT employee_account_invitations_employee_company_fk FOREIGN KEY(employee_id,company_id) REFERENCES employees(id,company_id),
  CONSTRAINT employee_account_invitations_member_fk FOREIGN KEY(company_id,user_id) REFERENCES company_members(company_id,user_id)
);
--> statement-breakpoint
CREATE TABLE company_custom_roles (
  id serial PRIMARY KEY,
  company_id integer NOT NULL REFERENCES companies(id),
  department_id integer NOT NULL REFERENCES company_departments(id),
  job_title text NOT NULL DEFAULT '',
  permissions_json jsonb NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  UNIQUE(company_id,department_id,job_title),
  CONSTRAINT company_custom_roles_department_company_fk FOREIGN KEY(department_id,company_id) REFERENCES company_departments(id,company_id),
  CONSTRAINT company_custom_roles_values_check CHECK(revision>0 AND char_length(job_title)<=100 AND jsonb_typeof(permissions_json)='array')
);
