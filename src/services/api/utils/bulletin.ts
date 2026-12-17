import { Prisma } from "@db/client";
import {
  can,
  rolesOf,
  type Actor,
  type AdminPermission,
  type Permission,
  type ProgrammeRoles,
} from "@/shared/bulletin/access.ts";
import { conflict, forbidden } from "@/shared/api/errors.ts";
import { ApiErrorCode } from "@/shared/api/errorCodes.ts";

/** Columns that record who created a row (and last changed it) */
export const createdByColumns = (actor: Actor) => ({
  createdById: actor.id,
  createdByUsername: actor.username,
  ...updatedByColumns(actor),
});

export const updatedByColumns = (actor: Actor) => ({
  updatedById: actor.id,
  updatedByUsername: actor.username,
});

type AuditColumns = {
  createdAt: Date;
  createdById: string;
  createdByUsername: string;
  updatedAt: Date;
  updatedById: string;
  updatedByUsername: string;
};

/** createdBy / updatedBy as the API returns them */
export const auditFields = (row: AuditColumns) => ({
  createdAt: row.createdAt,
  createdBy: { id: row.createdById, username: row.createdByUsername },
  updatedAt: row.updatedAt,
  updatedBy: { id: row.updatedById, username: row.updatedByUsername },
});

export function assertCan(actor: Actor, permission: Permission, roles: ProgrammeRoles): void {
  if (!can(actor, permission, roles)) {
    throw forbidden(
      `${actor.username} may not ${describe(permission)} (roles held: ${rolesOf(actor, roles).join(", ") || "none"})`,
      ApiErrorCode.NOT_PERMITTED,
      { permission, roles: rolesOf(actor, roles) }
    );
  }
}

export function assertAdmin(actor: Actor, permission: AdminPermission): void {
  if (!actor.admin) {
    throw forbidden(`Only administrators may ${describe(permission)}`, ApiErrorCode.NOT_PERMITTED, {
      permission,
      roles: [],
    });
  }
}

const describe = (permission: string) => permission.replace(/([A-Z])/g, " $1").toLowerCase();

export const revisionConflict = (currentRevision: number) =>
  conflict("Someone saved this since you opened it", ApiErrorCode.REVISION_CONFLICT, {
    currentRevision,
  });

export const isUniqueViolation = (error: unknown) =>
  error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002";
