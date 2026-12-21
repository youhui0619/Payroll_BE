import { readFileSync } from 'fs';
import { join } from 'path';
import { STARTER_ROLES } from './default-roles';
import { isPermissionKey, PERMISSION_KEYS, scopeAllowed } from './permissions';

const read = (name: string) =>
  readFileSync(
    join(__dirname, `../../prisma/migrations/${name}/migration.sql`),
    'utf8',
  );
const migration = read('20261216100000_add_dynamic_roles');
/** Later migrations that add permissions to the starter roles. */
const additions = [read('20261221100000_add_skip_approval_permissions')];

/** Rows of the VALUES list that ends with `) AS <alias>(`. */
function valuesRows(alias: string, sql = migration): string[][] {
  const end = sql.indexOf(`) AS ${alias}(`);
  const start = sql.lastIndexOf('(VALUES', end);
  return [
    ...sql.slice(start + '(VALUES'.length, end).matchAll(/\(([^()]*)\)/g),
  ].map((row) =>
    row[1].split(/,\s*/).map((cell) => cell.trim().replace(/^'|'$/g, '')),
  );
}

describe('permission catalog and starter roles', () => {
  it('uses dotted lowercase permission keys', () => {
    for (const key of PERMISSION_KEYS)
      expect(key).toMatch(/^[a-z_]+(\.[a-z_]+)+$/);
  });

  it('starter roles use known permissions with allowed scopes, once each', () => {
    for (const role of STARTER_ROLES) {
      const keys = role.permissions.map((grant) => grant.permission);
      expect(new Set(keys).size).toBe(keys.length);
      for (const grant of role.permissions) {
        expect(isPermissionKey(grant.permission)).toBe(true);
        expect(scopeAllowed(grant.permission, grant.scope)).toBe(true);
      }
    }
  });

  it('keeps owner-only permissions out of the hr role', () => {
    const hr = STARTER_ROLES.find((role) => role.key === 'hr')!;
    const keys = hr.permissions.map((grant) => grant.permission);
    for (const ownerOnly of [
      'role.manage',
      'user.manage',
      'company.manage',
      'payroll.self_pay.manage',
    ])
      expect(keys).not.toContain(ownerOnly);
  });

  it('migration inserts exactly the starter roles', () => {
    // Descriptions contain commas, so take key, name and the last column.
    expect(
      valuesRows('r').map((row) => [row[0], row[1], row[row.length - 1]]),
    ).toEqual(
      STARTER_ROLES.map((role) => [
        role.key,
        role.name,
        String(role.defaultForNewUsers),
      ]),
    );
  });

  it('migrations insert exactly the starter role permissions', () => {
    const fromSql = [migration, ...additions]
      .flatMap((sql) => valuesRows('p', sql))
      .map((row) => row.join(' '))
      .sort();
    const fromCode = STARTER_ROLES.flatMap((role) =>
      role.permissions.map(
        (grant) => `${role.key} ${grant.permission} ${grant.scope}`,
      ),
    ).sort();
    expect(fromSql).toEqual(fromCode);
  });
});
