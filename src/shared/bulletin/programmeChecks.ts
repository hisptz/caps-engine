import { emptyRoleNames, ROLE_NAMES, type ProgrammeRoles } from "@/shared/bulletin/access.ts";
import type { TemplateRequires } from "@/shared/bulletin/templateChecks.ts";

// ============================================================
// Programme checks: is a template compatible with a programme that links it, and is a
// programme ready to activate. Pure. Checks that need CHAP (does the setup still exist, does
// it have an alert policy, do its inputs include a name) stay in the app.
// ============================================================

export const RISK_STATUSES = ["ALERT", "WATCH", "NORMAL"] as const;
export type RiskStatus = (typeof RISK_STATUSES)[number];

/** Observed data roles a ROUTINE programme maps for the alert status; CHAP gets them from the setup */
export const STATUS_ROLES = ["CASES", "ALERT_THRESHOLD", "ALERT_FLAG"] as const;

/**
 * Names a CHAP programme's prediction setup supplies under these standard names. CAPS cannot see
 * the setup, so it takes them as mapped; the app checks them against CHAP.
 */
export const SETUP_SUPPLIED_NAMES = ["Cases", "Alert threshold", "Alert flag"];

export type ProgrammeShape = {
  source: "CHAP" | "ROUTINE";
  roles: ProgrammeRoles;
  predictionSetup: { id: string; name: string }[];
  observedData: { name: string; role: string }[];
  actions: { level: string; status: RiskStatus; text: string }[];
};

export type TemplateLink = {
  templateId: string;
  predictionSetupId: string | null;
  orgUnitLevel: { mode: "SETUP_LEVEL" } | { mode: "OFFICER_SELECTS"; levels: number[] };
};

/** A template link with its sending defaults, as activation checks it */
export type ActivationLink = TemplateLink & {
  defaultRecipientListId: string | null;
  defaultChannels: string[];
};

export type LinkedTemplate = {
  id: string;
  name: string;
  status: "DRAFT" | "ACTIVE" | "INACTIVE";
  requires: TemplateRequires;
};

export type Problem = { field: string; message: string; templateId?: string };

/** What stops a programme from using a template: unmapped data names and setup mismatches. */
export function findLinkProblems(
  programme: ProgrammeShape,
  link: TemplateLink,
  template: LinkedTemplate
): Problem[] {
  const problems: Problem[] = [];
  const at = (field: string, message: string) =>
    problems.push({ field, message, templateId: template.id });

  const mapped = new Set(programme.observedData.map((item) => item.name));
  if (programme.source === "CHAP") SETUP_SUPPLIED_NAMES.forEach((name) => mapped.add(name));
  const missing = template.requires.data.filter((name) => !mapped.has(name));
  if (missing.length > 0) {
    at(
      "observedData",
      `"${template.name}" needs data the programme has not mapped: ${missing.join(", ")}`
    );
  }

  if (template.requires.prediction) {
    if (programme.source !== "CHAP") {
      at(
        "templates",
        `"${template.name}" has prediction blocks; a routine programme cannot use it`
      );
    } else if (!link.predictionSetupId) {
      at(
        "templates",
        `"${template.name}" has prediction blocks; choose the prediction setup it reports on`
      );
    }
  }
  if (
    link.predictionSetupId &&
    !programme.predictionSetup.some((s) => s.id === link.predictionSetupId)
  ) {
    at(
      "templates",
      `"${template.name}" reports on prediction setup ${link.predictionSetupId}, which the programme does not link`
    );
  }
  if (link.orgUnitLevel.mode === "SETUP_LEVEL" && !link.predictionSetupId) {
    at(
      "templates",
      `"${template.name}" uses the setup's org unit level but has no prediction setup`
    );
  }
  return problems;
}

/** Everything still missing before the programme can be activated. */
export function findActivationProblems(
  programme: ProgrammeShape,
  links: { link: ActivationLink; template: LinkedTemplate }[]
): Problem[] {
  const problems: Problem[] = [];

  for (const role of emptyRoleNames(programme.roles)) {
    problems.push({
      field: `roles.${role}`,
      message: `Assign a user group or user to ${ROLE_NAMES[role]}`,
    });
  }

  if (programme.source === "CHAP") {
    if (programme.predictionSetup.length === 0) {
      problems.push({ field: "predictionSetup", message: "Link a CHAP prediction setup" });
    }
  } else {
    for (const role of STATUS_ROLES) {
      if (!programme.observedData.some((item) => item.role === role)) {
        problems.push({
          field: "observedData",
          message: `Map the ${role.toLowerCase().replace("_", " ")} data item`,
        });
      }
    }
  }

  for (const status of RISK_STATUSES) {
    if (!programme.actions.some((action) => action.status === status && action.text.trim())) {
      problems.push({
        field: "actions",
        message: `Write a recommended action for ${status.toLowerCase()}`,
      });
    }
  }

  if (links.length === 0) {
    problems.push({ field: "templates", message: "Link at least one template" });
  }
  for (const { link, template } of links) {
    if (template.status === "INACTIVE") {
      problems.push({
        field: "templates",
        message: `"${template.name}" is deactivated`,
        templateId: template.id,
      });
    }
    if (!link.defaultRecipientListId) {
      problems.push({
        field: "templates",
        message: `Choose who receives "${template.name}" bulletins`,
        templateId: template.id,
      });
    }
    if (link.defaultChannels.length === 0) {
      problems.push({
        field: "templates",
        message: `Choose how "${template.name}" bulletins are sent`,
        templateId: template.id,
      });
    }
    problems.push(...findLinkProblems(programme, link, template));
  }
  return problems;
}
