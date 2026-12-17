import { describe, expect, it } from "vitest";
import {
  actorSchema,
  can,
  describeRoles,
  emptyRoleNames,
  emptyRoles,
  rolesOf,
  type ProgrammeRoles,
} from "@/shared/bulletin/access.ts";

const roles: ProgrammeRoles = {
  programmeOfficer: { userGroups: [{ id: "OfficerGrp1", name: "Officers" }], users: [] },
  reviewerCertifier: { userGroups: [], users: [{ id: "Reviewer001", username: "cphiri" }] },
  programmeManager: { userGroups: [{ id: "ManagerGrp1", name: "Managers" }], users: [] },
};

const actor = (overrides: Partial<{ id: string; userGroups: string[]; admin: boolean }> = {}) =>
  actorSchema.parse({ id: "SomeUser001", username: "someone", ...overrides });

describe("programme roles", () => {
  it("finds roles through user groups and by user", () => {
    expect(rolesOf(actor({ userGroups: ["OfficerGrp1", "OtherGroup1"] }), roles)).toEqual([
      "programmeOfficer",
    ]);
    expect(rolesOf(actor({ id: "Reviewer001" }), roles)).toEqual(["reviewerCertifier"]);
    expect(rolesOf(actor({ id: "Reviewer001", userGroups: ["ManagerGrp1"] }), roles)).toEqual([
      "reviewerCertifier",
      "programmeManager",
    ]);
    expect(rolesOf(actor(), roles)).toEqual([]);
  });

  it("grants each role its own permissions only", () => {
    const officer = actor({ userGroups: ["OfficerGrp1"] });
    const manager = actor({ userGroups: ["ManagerGrp1"] });
    expect(can(officer, "generateBulletin", roles)).toBe(true);
    expect(can(officer, "certifyBulletin", roles)).toBe(false);
    expect(can(officer, "editProgramme", roles)).toBe(false);
    expect(can(manager, "editProgramme", roles)).toBe(true);
    expect(can(manager, "generateBulletin", roles)).toBe(false);
    expect(can(actor({ id: "Reviewer001" }), "certifyBulletin", roles)).toBe(true);
    expect(can(actor(), "viewProgramme", roles)).toBe(false);
  });

  it("lets administrators do everything", () => {
    expect(can(actor({ admin: true }), "certifyBulletin", emptyRoles())).toBe(true);
  });

  it("lists roles nobody holds", () => {
    expect(emptyRoleNames(emptyRoles())).toEqual([
      "programmeOfficer",
      "reviewerCertifier",
      "programmeManager",
    ]);
    expect(emptyRoleNames(roles)).toEqual([]);
  });

  it("describes the permission table", () => {
    const table = describeRoles();
    expect(table.roles.map((r) => r.role)).toEqual([
      "programmeOfficer",
      "reviewerCertifier",
      "programmeManager",
    ]);
    expect(table.administrator.permissions).toContain("editTemplates");
  });
});
