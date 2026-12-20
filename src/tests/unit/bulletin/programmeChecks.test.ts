import { describe, expect, it } from "vitest";
import { emptyRoles } from "@/shared/bulletin/access.ts";
import {
  findActivationProblems,
  findLinkProblems,
  type LinkedTemplate,
  type ProgrammeShape,
  type ActivationLink,
} from "@/shared/bulletin/programmeChecks.ts";

const filledRoles = () => {
  const roles = emptyRoles();
  roles.programmeOfficer.userGroups.push({ id: "OfficerGrp1", name: "Officers" });
  roles.reviewerCertifier.userGroups.push({ id: "ReviewGrp01", name: "Reviewers" });
  roles.programmeManager.users.push({ id: "Manager0001", username: "manager" });
  return roles;
};

const actions = (["ALERT", "WATCH", "NORMAL"] as const).map((status) => ({
  level: "ALL",
  status,
  text: `Do ${status}`,
}));

const chap: ProgrammeShape = {
  source: "CHAP",
  roles: filledRoles(),
  predictionSetup: [{ id: "12", name: "Malaria monthly" }],
  observedData: [{ name: "Rainfall · forecast", role: "CLIMATE" }],
  actions,
};

const predictionTemplate: LinkedTemplate = {
  id: "TplMonthly1",
  name: "Monthly",
  status: "DRAFT",
  requires: {
    prediction: true,
    data: ["Cases", "Rainfall · forecast"],
    visualizations: [],
    maps: [],
  },
};

const link: ActivationLink = {
  defaultRecipientListId: "RecipList01",
  defaultChannels: ["email"],
  templateId: "TplMonthly1",
  predictionSetupId: "12",
  orgUnitLevel: { mode: "SETUP_LEVEL" },
};

describe("findLinkProblems", () => {
  it("takes the setup's standard names as mapped for a CHAP programme", () => {
    expect(findLinkProblems(chap, link, predictionTemplate)).toEqual([]);
  });

  it("lists data the programme has not mapped", () => {
    const problems = findLinkProblems({ ...chap, observedData: [] }, link, predictionTemplate);
    expect(problems.map((p) => p.message)).toEqual([
      '"Monthly" needs data the programme has not mapped: Rainfall · forecast',
    ]);
  });

  it("needs a linked prediction setup for prediction blocks", () => {
    const messages = findLinkProblems(
      chap,
      { ...link, predictionSetupId: "99" },
      predictionTemplate
    ).map((p) => p.message);
    expect(messages).toEqual([
      '"Monthly" reports on prediction setup 99, which the programme does not link',
    ]);
    expect(
      findLinkProblems(
        chap,
        {
          ...link,
          predictionSetupId: null,
          orgUnitLevel: { mode: "OFFICER_SELECTS", levels: [2] },
        },
        predictionTemplate
      ).map((p) => p.message)
    ).toEqual(['"Monthly" has prediction blocks; choose the prediction setup it reports on']);
  });

  it("keeps prediction templates away from routine programmes", () => {
    const routine: ProgrammeShape = {
      ...chap,
      source: "ROUTINE",
      predictionSetup: [],
      observedData: [
        { name: "Cases", role: "CASES" },
        { name: "Rainfall · forecast", role: "CLIMATE" },
      ],
    };
    const problems = findLinkProblems(
      routine,
      { ...link, predictionSetupId: null, orgUnitLevel: { mode: "OFFICER_SELECTS", levels: [1] } },
      predictionTemplate
    );
    expect(problems.map((p) => p.message)).toEqual([
      '"Monthly" has prediction blocks; a routine programme cannot use it',
    ]);
  });
});

describe("findActivationProblems", () => {
  it("passes a complete CHAP programme", () => {
    expect(findActivationProblems(chap, [{ link, template: predictionTemplate }])).toEqual([]);
  });

  it("lists everything that is missing", () => {
    const fields = findActivationProblems(
      {
        source: "ROUTINE",
        roles: emptyRoles(),
        predictionSetup: [],
        observedData: [],
        actions: actions.slice(0, 1),
      },
      []
    ).map((p) => p.field);
    expect(fields).toEqual([
      "roles.programmeOfficer",
      "roles.reviewerCertifier",
      "roles.programmeManager",
      "observedData",
      "observedData",
      "observedData",
      "actions",
      "actions",
      "templates",
    ]);
  });

  it("refuses a deactivated template", () => {
    const problems = findActivationProblems(chap, [
      { link, template: { ...predictionTemplate, status: "INACTIVE" } },
    ]);
    expect(problems.map((p) => p.message)).toEqual(['"Monthly" is deactivated']);
  });
});
