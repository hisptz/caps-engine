import { z } from "zod";

// ============================================================
// Who may do what with a programme and its bulletins.
//
// A programme maps each role to DHIS2 user groups and users. What a role may do is fixed here,
// so every programme reads the same way and the app can show it (GET /programme-roles).
// Administrators (the app sends `admin: true` for users with the app's admin authority) may do
// everything, including the few things no programme role covers: creating and deleting
// programmes, and editing the shared templates.
//
// CAPS sees the caps route, not the DHIS2 user: the actor is who the app says is acting. The
// route's own authorities stay the boundary; these checks keep the rules in one place.
// ============================================================

const uidSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9]{10}$/, {
  message: "Must be a DHIS2 ID (11 letters and digits, starting with a letter)",
});

export const PROGRAMME_ROLES = [
  "programmeOfficer",
  "reviewerCertifier",
  "programmeManager",
] as const;
export type ProgrammeRole = (typeof PROGRAMME_ROLES)[number];

export const PERMISSIONS = [
  "viewProgramme",
  "editProgramme",
  "changeProgrammeStatus",
  "generateBulletin",
  "editDraft",
  "submitBulletin",
  "returnBulletin",
  "certifyBulletin",
  "withdrawBulletin",
  "startCorrection",
  "retryDeliveries",
  /** Recipient lists live in the DHIS2 data store and are shared, so the bulletin app checks this
   * one: any of the user's programmes granting it is enough */
  "manageRecipientLists",
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** Only administrators: no programme role grants these. */
export const ADMIN_ONLY = ["createProgramme", "deleteProgramme", "editTemplates"] as const;
export type AdminPermission = (typeof ADMIN_ONLY)[number];

export const ROLE_PERMISSIONS: Record<ProgrammeRole, readonly Permission[]> = {
  programmeOfficer: [
    "viewProgramme",
    "generateBulletin",
    "editDraft",
    "submitBulletin",
    "startCorrection",
  ],
  reviewerCertifier: ["viewProgramme", "returnBulletin", "certifyBulletin", "withdrawBulletin"],
  programmeManager: [
    "viewProgramme",
    "editProgramme",
    "changeProgrammeStatus",
    "retryDeliveries",
    "manageRecipientLists",
  ],
};

export const ROLE_NAMES: Record<ProgrammeRole, string> = {
  programmeOfficer: "Programme officer",
  reviewerCertifier: "Reviewer-certifier",
  programmeManager: "Programme manager",
};

export const actorSchema = z
  .object({
    id: uidSchema,
    username: z.string().min(1).max(255),
    /** IDs of the user's DHIS2 user groups, from `me`; matched against the programme's roles */
    userGroups: z.array(uidSchema).max(1000).default([]),
    /** The user has the bulletin app's admin authority */
    admin: z.boolean().default(false),
  })
  .strict();
export type Actor = z.infer<typeof actorSchema>;

const roleHoldersSchema = z
  .object({
    userGroups: z
      .array(z.object({ id: uidSchema, name: z.string().min(1).max(255) }).strict())
      .max(100)
      .default([]),
    users: z
      .array(z.object({ id: uidSchema, username: z.string().min(1).max(255) }).strict())
      .max(500)
      .default([]),
  })
  .strict();

export const programmeRolesSchema = z
  .object({
    programmeOfficer: roleHoldersSchema.default({ userGroups: [], users: [] }),
    reviewerCertifier: roleHoldersSchema.default({ userGroups: [], users: [] }),
    programmeManager: roleHoldersSchema.default({ userGroups: [], users: [] }),
  })
  .strict();
export type ProgrammeRoles = z.infer<typeof programmeRolesSchema>;

export const emptyRoles = (): ProgrammeRoles => ({
  programmeOfficer: { userGroups: [], users: [] },
  reviewerCertifier: { userGroups: [], users: [] },
  programmeManager: { userGroups: [], users: [] },
});

/** The roles the actor holds on a programme: through one of its user groups, or by name. */
export function rolesOf(actor: Actor, roles: ProgrammeRoles): ProgrammeRole[] {
  const groups = new Set(actor.userGroups);
  return PROGRAMME_ROLES.filter((role) => {
    const holders = roles[role];
    return (
      holders.users.some((user) => user.id === actor.id) ||
      holders.userGroups.some((group) => groups.has(group.id))
    );
  });
}

export function can(actor: Actor, permission: Permission, roles: ProgrammeRoles): boolean {
  if (actor.admin) return true;
  return rolesOf(actor, roles).some((role) => ROLE_PERMISSIONS[role].includes(permission));
}

/** Roles without anyone in them, for the activation check. */
export function emptyRoleNames(roles: ProgrammeRoles): ProgrammeRole[] {
  return PROGRAMME_ROLES.filter(
    (role) => roles[role].userGroups.length === 0 && roles[role].users.length === 0
  );
}

/** The permission table as the app shows it. */
export function describeRoles() {
  return {
    roles: PROGRAMME_ROLES.map((role) => ({
      role,
      name: ROLE_NAMES[role],
      permissions: ROLE_PERMISSIONS[role],
    })),
    administrator: {
      name: "Administrator",
      description:
        "Users with the bulletin app's admin authority: every permission on every programme.",
      permissions: [...PERMISSIONS, ...ADMIN_ONLY],
    },
  };
}
