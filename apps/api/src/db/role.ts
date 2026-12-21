import { sql } from 'drizzle-orm';
import type { Db } from './client.ts';

/**
 * Rights beyond reading and writing rows. A break-in could use any of them to leave something
 * behind (a trigger, a saved setting) that keeps a history and survives a reinstall.
 */
export async function extraRights(db: Db): Promise<string[]> {
  const { rows } = await db.execute<Record<string, boolean | number>>(sql`
    with me as (select * from pg_roles where rolname = current_user)
    select
      (select rolsuper from me) as superuser,
      (select rolcreaterole or rolcreatedb or rolreplication or rolbypassrls from me) as flags,
      -- Membership in any role: another login's rights, or pg_execute_server_program and the like.
      exists (select from pg_auth_members where member = (select oid from me)) as member,
      -- A schema of its own would come first in the search path and shadow the real tables.
      has_database_privilege(current_database(), 'CREATE')
        or exists (select from pg_namespace where nspname !~ '^pg_' and has_schema_privilege(oid, 'CREATE'))
        as creates,
      (select count(*)::int from pg_tables where schemaname = 'public' and tableowner = current_user) as owns,
      exists (
        select from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and (has_table_privilege(c.oid, 'TRUNCATE') or has_table_privilege(c.oid, 'TRIGGER')
            or has_table_privilege(c.oid, 'REFERENCES'))
      ) as tables,
      -- ALTER ROLE … SET on itself: for example a DateStyle that misreads dates, or logging of
      -- statement values on errors.
      exists (select from pg_db_role_setting where setrole = (select oid from me)) as settings,
      exists (
        select from pg_parameter_acl, aclexplode(paracl) acl where acl.grantee = (select oid from me)
      ) as parameters
  `);
  const row = rows[0] ?? {};
  const named: [string, string][] = [
    ['superuser', 'is a superuser'],
    ['flags', 'may create roles or databases, replicate or bypass row security'],
    ['member', 'is a member of another role'],
    ['creates', 'can create schemas or objects in them'],
    ['owns', 'owns tables'],
    ['tables', 'may truncate tables or add triggers or references to them'],
    ['settings', 'has saved session settings (ALTER ROLE … SET)'],
    ['parameters', 'may change server settings'],
  ];
  return named.filter(([key]) => row[key]).map(([, text]) => text);
}
