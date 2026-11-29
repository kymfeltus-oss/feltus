# Database migrations

Use the Supabase CLI to create timestamped migrations:

```powershell
supabase migration new <descriptive_name>
```

Commit each migration with the application code. Treat an applied migration as
immutable; make later changes in a new migration. Use these migrations for
FeltusBase-owned tables, functions, grants, and row-level security policies.
Let the local Supabase-compatible database provision its own platform roles,
schemas, and extensions rather than recreating those in an application
migration.

Generated-app assets use the private `feltus-app-assets` bucket and must be
stored beneath an application UUID prefix. Its `storage.objects` policies use
`feltus_app_data_owner_or_user`; do not add public or unscoped access policies.

Maya Beauty's bookings table grants `service_role` only `DELETE` and `SELECT`
on the `id` column so privileged cleanup can filter by row ID without granting
table-wide reads. Keep this grant scoped to that model.

Keep migration files free of credentials. The local Supabase CLI tracks its
migrations in `supabase_migrations.schema_migrations`. Production Compose runs
`scripts/migrate.sh`, which applies the same files in filename order and tracks
them in `feltus_internal.schema_migrations`. Each production migration runs in
a transaction; treat an applied migration as immutable.
