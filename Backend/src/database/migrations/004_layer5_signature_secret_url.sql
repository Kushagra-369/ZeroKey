BEGIN;
DO $$
DECLARE r record;
BEGIN
 FOR r IN SELECT conrelid::regclass AS tbl, conname, pg_get_constraintdef(oid) AS def
 FROM pg_constraint WHERE contype='c' AND conrelid IN ('layer5_credentials'::regclass,'layer5_login_verifications'::regclass,'layer5_used_sample_hashes'::regclass)
 AND pg_get_constraintdef(oid) LIKE '%component%' AND pg_get_constraintdef(oid) LIKE '%signature%'
 LOOP
   EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',r.tbl,r.conname);
   EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s',r.tbl,r.conname,replace(r.def,'''signature''','''signature'', ''secret_url'''));
 END LOOP;
END $$;
COMMIT;
