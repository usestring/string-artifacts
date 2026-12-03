-- Artifacts published before Clerk sign-in carry no organization. No database made after that holds such rows,
-- so this migration changes nothing. It stays so that every database records the same migrations.
SELECT 1;
