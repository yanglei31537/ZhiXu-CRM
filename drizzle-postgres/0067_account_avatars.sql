CREATE TABLE account_avatars (
  user_id integer PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  jpeg bytea NOT NULL,
  updated_at timestamp with time zone NOT NULL DEFAULT now(),
  CONSTRAINT account_avatars_size_check CHECK (octet_length(jpeg) BETWEEN 1 AND 262144)
);
