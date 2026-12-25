# Plan: dynamic users, roles and permissions

Status: v5, approved 2026-12-16. Nothing implemented yet.

## 0. Decisions so far

| # | Decision |
|---|---|
| D1 | Owner is an on/off setting on the user (`isOwner`), not a role. Owners can do everything; there must be at least one active owner. |
| D2 | A user's access can be limited to **specific branches** (work locations): only Branch A, Branch A + B, or all branches. The same mechanism also allows specific departments. |
| D3 | Configurable approval chains are **phase 2**. Phase 1 replaces role names with permissions in the current flows. |
| D4 | `/auth/me` and the login payload can change shape now. |
| D5 | Starter roles: **`hr`**, **`employee`** and **`line_manager`** (the last one keeps today's manager approvals working, B6). No `finance` role. |
| D6 | Approval is permission-based for **every module with approval**: leave, claim, overtime, attendance adjustment, commission, payroll run. Anyone holding the approve permission for that employee can approve, not only department heads. |
| D8 | A user gets their roles' permissions by default, and can also be given **extra permissions of their own** (with their own scope and branch/department coverage) on top. |
| D9 | No FINANCE users exist today. If any are found during migration, they get the `hr` role. |
| D7 | **Everything follows permissions.** Code never checks a role name or key, because we can't know which roles a company will create. Roles are only bundles of permissions. Self-service actions (apply leave, clock in, own payslip, ...) are permissions too, at `OWN` scope. Being someone's manager or department head grants nothing by itself; it only matters when a permission uses the `DIRECT_REPORTS` or `HEADED_DEPARTMENTS` scope. |

## 1. Where we are today

| Piece | Today |
|---|---|
| Roles | Fixed enum `Role { OWNER, HR, FINANCE, EMPLOYEE }` in `company_memberships.roles Role[]` |
| API guard | `@Roles(...)`: 133 usages in 27 controllers |
| Service rules | About 60 `privileged(m, [...])` calls |
| Approvals | `ApprovalStage { MANAGER, HR, FINANCE }`. MANAGER = `employee.managerId`; HR/FINANCE = anyone with those roles. Leave policies add `MANAGER / MANAGER_HR / HR_ONLY / NO_APPROVAL`. Commission records are always created PENDING. |
| Auto-approve | Leave/claim/OT only: an admin creates for someone **without a manager** |
| Notifications | Recipients picked by role |

Every `@Roles` list that includes FINANCE also includes HR, so today FINANCE ⊆ HR.

## 2. Model

### 2.1 Concepts

- **Permission**: a fixed key in code, e.g. `claim.approve`. Not user-editable.
- **Role**: per company, created and edited by users. A role is a set of permissions, and each permission carries a **scope type**.
- **Role assignment**: a membership holds 0..n roles. Each assignment has a **coverage**, set when assigning: which **branches** (work locations) and/or **departments** it applies to. So one "HR Executive" role can be given to Alice for Branch A, to Bob for Branch A + B, and to Carol for all branches, without making a role per branch.
- **User permissions**: extra grants given directly to one user, on top of their roles. They have the same shape as a role permission (permission + scope + branch/department coverage). They only add access; they never remove what a role gives. To give someone less, give them a narrower role.
- **Effective access** = the union of all role assignments and user permissions. If the same permission is granted twice, the employee sets are combined.
- **Owner**: bypasses every check except "cannot approve your own request".

### 2.2 Scope types

| Scope | Employees covered |
|---|---|
| `OWN` | Only my own employee record |
| `DIRECT_REPORTS` | Employees whose `managerId` is me |
| `HEADED_DEPARTMENTS` | Departments where I am `headOfDepartment` (+ sub-departments) |
| `ASSIGNED` | Employees inside the assignment's coverage: branch ∈ selected branches (empty = all branches) **and** department ∈ selected departments + sub-departments (empty = all departments). Both empty = the whole company. |
| `COMPANY` | Everyone |

Company-level permissions (settings, payroll run actions, role management) only allow `COMPANY`.

### 2.3 Schema (one new incremental migration, snake_case `@@map`)

```prisma
enum PermissionScope { OWN DIRECT_REPORTS HEADED_DEPARTMENTS ASSIGNED COMPANY }

model Role {            // @@map("roles"), @@unique([companyId, key])
  id, companyId, key, name, description?, active Boolean, createdAt, updatedAt   // no "system" flag: seeded roles are ordinary roles
  permissions RolePermission[]
  assignments MembershipRole[]
}

model RolePermission {  // @@map("role_permissions"), @@id([roleId, permission])
  roleId, permission String, scope PermissionScope
}

model MembershipRole {  // @@map("membership_roles"), @@unique([membershipId, roleId])
  id, membershipId, roleId, createdAt, createdBy
  locations   MembershipRoleLocation[]     // selected branches; none = all branches
  departments MembershipRoleDepartment[]   // selected departments; none = all departments
}

model MembershipPermission {     // @@map("membership_permissions"): extra grants for one user
  id, membershipId, permission String, scope PermissionScope, createdAt, createdBy
  locations   MembershipPermissionLocation[]    // only used when scope = ASSIGNED
  departments MembershipPermissionDepartment[]
  // @@unique([membershipId, permission])
}
// MembershipPermissionLocation / MembershipPermissionDepartment: same shape as the role-assignment ones

model MembershipRoleLocation {   // @@map("membership_role_locations")
  membershipRoleId, companyId, locationId     // @@id([membershipRoleId, locationId])
}

model MembershipRoleDepartment { // @@map("membership_role_departments")
  membershipRoleId, companyId, departmentId   // @@id([membershipRoleId, departmentId])
}

// Membership: + isOwner Boolean @default(false)
// Company:    + permissionsVersion Int @default(0)   (cache key)
```

The permission catalog lives in code (`src/auth/permissions.ts`), so typos fail at compile time. `GET /permissions` returns it to the frontend.

**Data migration** (inside the same migration; nothing runs automatically):
1. Create the tables and add `is_owner`.
2. Each company gets two ordinary starter roles, `hr` and `employee` (seed data only; no code refers to them).
3. `is_owner = 'OWNER' = ANY(roles)`. HR and FINANCE members get `hr`, and EMPLOYEE members get `employee`.
4. The old `roles` column and `Role` enum stay until a later cleanup migration.

### 2.4 Permission catalog (first cut)

`*` = takes an employee scope; the rest are company-level.

| Module | Permissions |
|---|---|
| Admin | `company.manage`, `user.view`, `user.manage`, `role.manage` |
| Organization | `organization.manage` (departments, positions, locations, schedules, holidays) |
| Employee | `employee.view`*, `employee.manage`*, `employee.import`, `employee.export`*, `employee.account.manage`*, `employee.salary.view`*, `employee.salary.manage`* |
| Attendance | `attendance.view`*, `attendance.correct`*, `attendance.adjustment.approve`* |
| Leave | `leave.policy.manage`, `leave.entitlement.manage`*, `leave.view`*, `leave.apply_on_behalf`*, `leave.approve`* |
| Claim | `claim.type.manage`, `claim.view`*, `claim.apply_on_behalf`*, `claim.approve`*, `claim.pay`* |
| Overtime | `overtime.view`*, `overtime.apply_on_behalf`*, `overtime.approve`* |
| Commission | `commission.view`*, `commission.manage`*, `commission.approve`* |
| Payroll | `payroll.view`, `payroll.run.prepare`, `payroll.run.approve`, `payroll.run.publish`, `payroll.run.pay`, `payroll.settings.manage`, `payroll.profile.view`*, `payroll.profile.manage`*, `payroll.self_pay.manage` |
| Statutory | `statutory.view`, `statutory.manage` |
| Payslip | `payslip.view`* |
| Reports | `report.view`* |
| Settings | `settings.manage` |
| Self-service | `attendance.clock`, `attendance.adjustment.apply`, `leave.apply`, `claim.apply`, `overtime.apply` (scope `OWN`). Viewing your own records uses the module's `*.view` at `OWN` (e.g. `payslip.view@OWN`, `leave.view@OWN`). |

Only these need nothing but a login: login, `/auth/me`, change password, and your own notifications.

### 2.5 Enforcement

- Remove `@Roles` and the role check in `AuthGuard`. Add `@Permission(...)` and a `PermissionGuard` for the coarse "has this permission at any scope" check.
- `AccessService`:
  - `can(actor, perm)`: holds the permission at any scope
  - `canFor(actor, perm, employeeId)`: the scope covers this employee
  - `scopeWhere(actor, perm)`: a Prisma filter for list endpoints
- Loaded once per request with the membership. Permissions are not in the JWT, so role edits apply immediately.

### 2.6 New endpoints

`GET /permissions` (each entry has `key`, `kind` and allowed `scopes`), CRUD `/roles` (`PATCH /roles/:id` may also replace `permissions`), `PATCH /roles/:id/permissions`, `PATCH /users/:userId/roles` (body: `[{ roleId, locationIds: [], departmentIds: [] }]`), `PATCH /users/:userId/permissions` (body: `[{ key, scope?, locationIds: [], departmentIds: [] }]`; scope defaults by kind: self → OWN, company → COMPANY, employee → ASSIGNED), and `PATCH /users/:userId/owner { isOwner }` (owner only). These were `/memberships/:id` until the API was changed to speak only in user ids. `/auth/me` returns `{ isOwner, roles:[{id,key,name,locationIds,departmentIds}], extraPermissions:[...], permissions (effective, merged):[{key, scope, locationIds?, departmentIds?}] }`.

## 3. Default roles

| Role | Grants |
|---|---|
| `hr` | Every permission at `COMPANY` scope except `role.manage`, `company.manage`, `payroll.settings.manage`, `statutory.manage` and `payroll.self_pay.manage` (all owner-only today) |
| `employee` | Self-service permissions at `OWN` scope (today's EMPLOYEE access) |
| `line_manager` | View and approve leave, claims, OT and attendance adjustments at `DIRECT_REPORTS` (given to current managers by the migration, see B6) |

`roles.defaultForNewUsers` marks roles that new employee logins receive (the starter `employee` role).

These are starter data only. A company can edit, rename or delete them, and create any others (Finance, Head of Department, Line Manager, Branch HR, ...). The code only ever asks "does this user hold permission X covering employee Y?".

## 4. Approvals in phase 1

Modules: leave, claim, overtime, attendance adjustment, commission, payroll run.

- **Who can approve**: anyone with `<module>.approve` whose scope covers the employee, plus owners. Payroll run approve, publish and pay are company-level.
- **Never your own**: nobody approves a request about themselves, owner included.
- **Auto-approve on behalf**: when the creator applies for someone else and holds `<module>.skip_approval` covering that employee (separate from `<module>.approve`, see the skip-approval note below), the request is saved as `APPROVED` (`decidedBy` = creator, event `AUTO_APPROVED`). This replaces today's "no manager" condition.
- **Pending lists** show only items the user can decide.
- **Notifications** go to everyone who can decide the item.
- **Single step in phase 1**: one covering approver's decision is final. Today's MANAGER → HR/FINANCE stages and the leave policy options `MANAGER`, `MANAGER_HR` and `HR_ONLY` can't be expressed without assuming roles, so they become "approval required" until phase 2 chains (see B7). `NO_APPROVAL` stays.

## 5. Implementation order

Progress (2026-12-18): steps 1, 2, 3 and 6 are done on `feat/dynamic-rbac`. Steps 4 and 5 are in progress, module by module.

Step 4 progress:
- Employees: done. List and export show only employees the caller's `employee.view` / `employee.export` reaches. Detail, calendar, lifecycle, salary history and account endpoints return 404 outside the caller's scope. The detail omits salary unless `employee.salary.view` reaches the employee. Create and edit must keep the employee inside the caller's `employee.manage` scope, and setting `basicSalary` needs `employee.salary.manage`. The manager picker is open to anyone who manages employees. - Self-pay: done after merging `fix/leaver-pay-and-self-pay-guards`. Changing pay on your own employee record (salary, pay/bank/statutory/employment fields, payroll inputs, corrections, commissions) needs `payroll.self_pay.manage`; owners hold it implicitly. Approving a payroll run you calculated stays owner-only.
- Claims: done. `GET /claims` lists claims of employees `claim.view` reaches; `/claims/pending` lists pending claims that the caller's `claim.approve` reaches, never their own; detail is visible to the claimant and to anyone whose `claim.view`, `claim.approve` or `claim.pay` reaches the employee. Submitting for yourself needs `claim.apply`; for someone else, `claim.apply_on_behalf` over them. Approval is one step: anyone whose `claim.approve` reaches the employee decides (never their own claim). A claim entered by someone who may approve it is approved at once. The approval notification goes to every active member whose `claim.approve` reaches the claimant (`AccessService.holders`). Marking paid needs `claim.pay` over the employee. Claims still pending at an old MANAGER/FINANCE stage are decided in one step.
- Leave: done. Application lists, the overview, one employee's applications and balances follow `leave.view` (balances and detail also `leave.approve`); `/leave/pending` lists applications the caller's `leave.approve` reaches, never their own. Applying for yourself needs `leave.apply`; for someone else, `leave.apply_on_behalf` over them. Approval is one step: MANAGER, MANAGER_HR and HR_ONLY policies all mean "approval required" and anyone whose `leave.approve` reaches the employee decides; NO_APPROVAL stays automatic. Leave entered by someone who may approve it is approved at once. Approval notifications go to everyone whose `leave.approve` reaches the applicant. Cancelling someone else's leave needs `leave.apply_on_behalf` or `leave.approve` over them. Line managers (starter `line_manager` role) can now read their reports' leave balances.
- Overtime: done. `GET /overtime` lists overtime of employees `overtime.view` reaches; `/overtime/pending` lists pending overtime the caller's `overtime.approve` reaches, never their own; detail allows `overtime.view` or `overtime.approve`. Submitting for yourself needs `overtime.apply`; for someone else, `overtime.apply_on_behalf` over them. Approval is one step by anyone whose `overtime.approve` reaches the employee, except the employee and whoever entered the request. Overtime entered by someone who may approve it is approved at once. New: an `OVERTIME_APPROVAL_REQUIRED` notification goes to everyone who can approve. Cancelling someone else's overtime needs `overtime.apply_on_behalf` or `overtime.approve` over them.
- Attendance: done. The company calendar and attendance list show employees `attendance.view` reaches; one employee's calendar needs `attendance.view` over them (404 otherwise). Adjustments: employees request corrections to their own attendance (`attendance.adjustment.apply`); `GET /attendance/adjustments` lists adjustments of employees `attendance.view` or `attendance.adjustment.approve` reaches; `/adjustments/pending` lists pending ones the caller's `attendance.adjustment.approve` reaches, never their own. Approval is one step by anyone whose `attendance.adjustment.approve` reaches the employee, never their own. New: an `ATTENDANCE_ADJUSTMENT_APPROVAL_REQUIRED` notification goes to everyone who can approve. Direct corrections need `attendance.correct` over the employee.
- Commission: done. `GET /commission/records` lists records of employees `commission.view` reaches; `/records/pending` lists pending records the caller's `commission.approve` reaches, never their own; detail allows `commission.view`, `commission.approve` or `commission.manage`. Creating, editing, deleting and cancelling need `commission.manage` over the employee (404 otherwise); the self-pay rule still applies. A record created by someone who may approve it is approved at once; otherwise a new `COMMISSION_APPROVAL_REQUIRED` notification goes to everyone whose `commission.approve` reaches the employee. Anyone whose `commission.approve` reaches the employee decides, never their own.
- Payslips: done. A run's payslip list and single payslips follow `payslip.view`. Holders of `payslip.view` at any scope other than OWN count as payroll staff for the employees they reach and also see payslips marked ADMINS_ONLY; employees see their own published payslip unless it is ADMINS_ONLY.
- Files: done. Besides your own files, `employee.manage` over an employee reads and archives all of their files; claim receipts are also readable through `claim.view`, `claim.approve` or `claim.pay`, leave documents through `leave.view` or `leave.approve`, and overtime documents through `overtime.view` or `overtime.approve`. Uploading for someone else needs `employee.manage`, or the matching `*.apply_on_behalf` for request documents. Company logos need company-wide `company.manage` or `settings.manage`.
- The legacy `privileged` and `mayRead` helpers are removed; no service checks role names any more.
- Skip-approval: done. Following the frontend role design (`canSkipApprovalOnCreate`), auto-approval no longer follows `<module>.approve`. New permissions `leave.skip_approval`, `claim.skip_approval`, `overtime.skip_approval` and `commission.skip_approval` (employee scope) decide it: a request or record created for another employee whom the creator's skip-approval reaches is approved at once; never your own. `.approve` alone now leaves what you create pending. The starter `hr` role gets all four company-wide; migration `20261221100000_add_skip_approval_permissions` adds them to existing `hr` roles. `line_manager` does not get them.
- Remaining employee-scope permissions: done. A new `@EmployeePermission(param, ...)` guard check requires the permission to reach the employee in the route (404 otherwise); it covers the payroll profile, tax openings, tax family and tax expense endpoints (`payroll.profile.view` / `payroll.profile.manage`) and `PATCH /employees/:id/assignment` (`employee.manage`, and the employee must stay in that scope after a manager or location change). Leave balance adjustments need `leave.entitlement.manage` over the employee; accrual runs post only for employees it reaches (postings are idempotent). The dashboard and CSV reports count and export only employees `report.view` reaches; payroll run statuses and public holidays stay company-wide. Every `employee`-kind permission now works at branch or department scope.
- Legacy roles removed: done. Migration `20261221120000_drop_legacy_membership_roles` drops `company_memberships.roles` and the `"Role"` enum; nothing reads or writes them any more (the seed finds the owner by `isOwner`; approver notifications go only to explicit `userIds` or an employee's own login).

Notes from step 3:
- Endpoints use `@Permission` (company-wide) where they were admin-only, so a narrower grant cannot reach a service that does not yet filter by scope. Step 4 moves each endpoint to `@ScopedPermission` as its service learns to filter. Endpoints that had no role guard (applying, approval queues, decisions, payslips) already use `@ScopedPermission`, because their services limit results to the caller's own records and reports.
- Creating a draft statutory rule set now needs `statutory.manage` (owner-only by default); HR could create drafts before.
- A non-owner may only issue a password reset for a member whose access they could grant themselves.


1. Permission catalog and `AccessService`, with unit tests per scope type.
2. Schema, migration and backfill, seed defaults, README setup steps.
3. `@Permission` guard; replace all 133 `@Roles`.
4. Replace the ~60 `privileged()` checks module by module.
5. Approval rules and notifications (section 4).
6. Role, permission and assignment endpoints; `/auth/me` and the login payload.
7. Tests per use case in section 7; regenerate `openapi.json`.
8. Later: a migration that drops the old `roles` column and `Role` enum.

## 6. Phase 2 (not now)

Configurable approval chains per module or type, as ordered steps of `{ permission, scope }`, replacing `ApprovalStage`.

## 7. Use cases to confirm

Proposed behaviour for each case. Mark ✅ or correct it.

### A. Users, roles and owner

| ID | Use case | Proposed behaviour |
|---|---|---|
| A1 | Owner creates a custom role "Finance" with `claim.view`, `claim.pay`, `payroll.*` | Allowed. Role is usable immediately. |
| A2 | HR (no `role.manage`) opens role settings | 403 |
| A3 | A user with `role.manage` (not owner) edits a role | Allowed, but only with permissions they hold themselves at the same or wider scope |
| A4 | A user changes their own roles | Blocked. Another user with `user.manage` or an owner must do it. |
| A5 | The last active owner removes their own owner flag or deactivates themselves | Blocked |
| A6 | Existing FINANCE members during migration | They get the `hr` role (none exist today) ✅ |
| A7 | Delete a role still assigned to someone | Blocked; deactivate instead. A deactivated role grants nothing. |
| A8 | Edit or delete the starter roles `hr` / `employee` | Allowed, like any role (A7 still applies) |
| A9 | A user has two roles: "HR Exec" (Branch A) and "Line Manager" (direct reports) | Access = Branch A employees + their direct reports |
| A9a | "HR Exec" assigned with branches = [A] | Covers only employees whose work location is Branch A |
| A9b | Same role assigned with branches = [A, B] | Covers Branch A and Branch B |
| A9c | Same role assigned with no branch selected | Covers all branches, including branches added later |
| A9d | Branches = [A] and departments = [Sales] | Covers only Sales employees in Branch A |
| A9e | Employee with no work location, user limited to Branch A | Not covered (only all-branch coverage, `COMPANY`, their manager via `DIRECT_REPORTS`, or themselves) |
| A9f | Employee transfers from Branch A to Branch B | Branch A users lose access to them immediately; Branch B users gain it (current location is used) |
| A9g | A selected branch is deactivated | The assignment keeps it; it just matches fewer employees. Branch is shown as inactive in the UI. |
| A10 | Role permissions are edited while a user is logged in | Takes effect on their next request; no re-login needed |
| A11 | An assignment selects a department that has sub-departments | Sub-departments are included automatically |
| A12 | A user with no roles (only a login) | Can log in and change password only. Can't apply leave or clock in until given a role with those permissions. |
| A14 | User has role "Employee" plus an extra user permission `claim.approve` @ `ASSIGNED` (Branch A) | Can do everything the Employee role allows, and also approve Branch A claims |
| A15 | The role is edited later | The user picks up the role change; their extra permissions stay as they are |
| A16 | The same permission comes from both a role and a user grant | Coverage is combined (e.g. role gives Branch A, user grant gives Branch B → A + B) |
| A17 | A user tries to give themselves extra permissions | Blocked, same as A4. Granting requires `user.manage`, and non-owners can only grant what they hold (A3). |
| A13 | Company removes `claim.apply` from the `employee` role | Those employees can no longer submit claims (the menu is hidden; API returns 403) |

### B. Approval (leave, claim, OT, attendance adjustment, commission)

| ID | Use case | Proposed behaviour |
|---|---|---|
| B1 | Employee submits a claim; department head has `claim.approve` @ `HEADED_DEPARTMENTS` | Head sees it in pending and can approve or reject |
| B2 | Same claim; an HR Exec has `claim.approve` @ `ASSIGNED` = that department | Also can approve. The first decision wins; the other sees "already decided". |
| B3 | A user with `claim.approve` for Branch A tries to approve a Branch B claim | 403, and it doesn't appear in their pending list |
| B4 | An approver approves their own request | Always blocked, owner included |
| B5 | Nobody holds approve covering the employee | Only owners can approve. When it's submitted, owners get notified. |
| B6 | Direct manager **without** any approve permission | Cannot approve. The manager needs `<module>.approve` @ `DIRECT_REPORTS`. The migration creates a "Line Manager" role with those approve permissions and assigns it to current managers who have a login, so today's flow keeps working. |
| B7 | Today's two-step flows (leave `MANAGER_HR`, claim manager → finance) | Phase 1: a single step. Any covering approver's decision is final. Multi-step returns in phase 2 as a configurable chain. Pending two-step items at migration time are moved to single step. |
| B8 | Leave policy `MANAGER` / `MANAGER_HR` / `HR_ONLY` | All mean "approval required" in phase 1 (setting kept, ignored until phase 2) |
| B9 | Leave policy `NO_APPROVAL` | Auto-approved on submit, as today |
| B10 | Attendance adjustment approval | Same rules as B1–B7 with `attendance.adjustment.approve` |
| B11 | Commission record approval | `commission.approve` covering the employee; creator ≠ approver unless auto-approved (C3) |
| B12 | Payroll run approve, publish and pay | Separate company-level permissions; no per-employee check |
| B13 | Approver loses the permission while an item is pending | The item stays pending, and other covering approvers or owners can decide it |
| B14 | Employee moves department while a request is pending | Coverage uses the employee's **current** department at decision time |

### C. Create on behalf and auto-approve

| ID | Use case | Proposed behaviour |
|---|---|---|
| C1 | HR (`leave.apply_on_behalf` + `leave.skip_approval` @ `COMPANY`) creates leave for an employee | Saved as `APPROVED`, logged as `AUTO_APPROVED` by the HR user. Same for claim, OT, attendance correction and commission. |
| C2 | Department head creates OT for their team (has `overtime.apply_on_behalf` + `overtime.skip_approval` @ `HEADED_DEPARTMENTS`) | Auto-approved; with only `overtime.approve` it stays pending |
| C3 | Someone with `apply_on_behalf` but **no** `skip_approval` covering the employee | Created as `PENDING` and goes through normal approval |
| C4 | HR creates a request for **themselves** | Not auto-approved; normal flow (B4 applies) |
| C5 | Leave balance, payroll lock and policy checks on auto-approve | Still enforced; auto-approve only skips the approval step |
| C6 | Auto-approved item notifications | The employee gets "approved"; no approver notification |

### D. Data visibility and self-pay

| ID | Use case | Proposed behaviour |
|---|---|---|
| D1 | Branch HR with `employee.view` @ `ASSIGNED` (Branch A) opens the employee list | Sees only Branch A employees |
| D2 | Same user opens a Branch B employee by URL | 404 (so it doesn't reveal the employee exists) |
| D3 | Employee without a department | Not covered by a department-limited assignment; still covered by branch-only or all coverage, `COMPANY`, `DIRECT_REPORTS` (their manager) or `OWN` |
| D4 | Admin edits pay or bank fields on their own employee record | Blocked unless they have `payroll.self_pay.manage` (owners have it implicitly) |
| D5 | Reports and exports | Filtered by the user's `report.view` / `employee.export` scope |
| D6 | Employee views own payslip, leave balance, claims | Needs `payslip.view` / `leave.view` / `claim.view` @ `OWN` (given by the starter `employee` role) |
