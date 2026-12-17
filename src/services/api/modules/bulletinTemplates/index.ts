import { Elysia } from "elysia";
import { BulletinTemplateService } from "@/services/api/modules/bulletinTemplates/service.ts";
import {
  createTemplateBody,
  listTemplatesQuery,
  templateActionBody,
  templateIdParams,
  templateVersionParams,
  updateTemplateBody,
  validateTemplateBody,
} from "@/services/api/modules/bulletinTemplates/model.ts";
import { BLOCK_TYPES, REQUIRED_BLOCKS } from "@/shared/bulletin/templateChecks.ts";
import { STARTERS } from "@/shared/bulletin/starterTemplates.ts";

const templateService = new BulletinTemplateService();

const writeResponses = {
  "403": { description: "Administrators only (`not_permitted`)" },
  "404": { description: "No such template" },
  "409": {
    description:
      "`revision_conflict` (details.currentRevision), `invalid_transition` or `template_in_use`",
  },
  "422": {
    description:
      "`template_invalid` (details.items: line, severity, message) or `template_incompatible` (details.problems)",
  },
};

// /templates already serves workflow templates, so bulletin templates live under their own path
export const bulletinTemplatesModule = new Elysia({ tags: ["Bulletin templates"] })
  .get(
    "/bulletin-templates/blocks",
    () => ({ blockTypes: BLOCK_TYPES, required: REQUIRED_BLOCKS, starters: STARTERS }),
    {
      detail: {
        summary: "Block types, required blocks and starter layouts",
        operationId: "describeBulletinBlocks",
        responses: { "200": { description: "The block contract" } },
      },
    }
  )
  .get("/bulletin-templates", ({ query }) => templateService.listTemplates(query), {
    query: listTemplatesQuery,
    detail: {
      summary: "List bulletin templates",
      description:
        "Current version, without html. usedBy=<programme id> lists the templates one programme links.",
      operationId: "listBulletinTemplates",
      responses: { "200": { description: "{ items, pagination }" } },
    },
  })
  .post(
    "/bulletin-templates",
    async ({ body, set }) => {
      const { created, template } = await templateService.createTemplate(body);
      set.status = created ? 201 : 200;
      return template;
    },
    {
      body: createTemplateBody,
      detail: {
        summary: "Create a template (version 1, DRAFT)",
        description:
          "From a starter layout (PREDICTION, ROUTINE, BLANK) or from html. Checks run first; warnings are saved and returned.",
        operationId: "createBulletinTemplate",
        responses: {
          "201": { description: "Created" },
          "200": { description: "A template with this ID already exists" },
          ...writeResponses,
        },
      },
    }
  )
  .post("/bulletin-templates/validate", ({ body }) => templateService.validateTemplate(body.html), {
    body: validateTemplateBody,
    detail: {
      summary: "Check template html without saving",
      operationId: "validateBulletinTemplate",
      responses: { "200": { description: "{ valid, errors, warnings, blocks, requires }" } },
    },
  })
  .get("/bulletin-templates/:id", ({ params }) => templateService.getTemplate(params.id), {
    params: templateIdParams,
    detail: {
      summary: "Get a template's current version",
      operationId: "getBulletinTemplate",
      responses: {
        "200": { description: "With html and blocks" },
        "404": { description: "No such template" },
      },
    },
  })
  .put(
    "/bulletin-templates/:id",
    ({ params, body }) => templateService.updateTemplate(params.id, body),
    {
      params: templateIdParams,
      body: updateTemplateBody,
      detail: {
        summary: "Save a template",
        description:
          "With the revision it was based on. New html or page settings make the next version, which must still suit every programme that links the template.",
        operationId: "updateBulletinTemplate",
        responses: { "200": { description: "Saved" }, ...writeResponses },
      },
    }
  )
  .get(
    "/bulletin-templates/:id/versions",
    ({ params }) => templateService.listVersions(params.id),
    {
      params: templateIdParams,
      detail: {
        summary: "List a template's versions",
        operationId: "listBulletinTemplateVersions",
        responses: {
          "200": { description: "Newest first" },
          "404": { description: "No such template" },
        },
      },
    }
  )
  .get(
    "/bulletin-templates/:id/versions/:v",
    ({ params }) => templateService.getVersion(params.id, params.v),
    {
      params: templateVersionParams,
      detail: {
        summary: "Get one version of a template",
        operationId: "getBulletinTemplateVersion",
        responses: {
          "200": { description: "The version" },
          "404": { description: "No such version" },
        },
      },
    }
  )
  .post(
    "/bulletin-templates/:id/activate",
    ({ params, body }) => templateService.activateTemplate(params.id, body),
    {
      params: templateIdParams,
      body: templateActionBody,
      detail: {
        summary: "Activate a template",
        operationId: "activateBulletinTemplate",
        responses: { "200": { description: "Activated" }, ...writeResponses },
      },
    }
  )
  .post(
    "/bulletin-templates/:id/deactivate",
    ({ params, body }) => templateService.deactivateTemplate(params.id, body),
    {
      params: templateIdParams,
      body: templateActionBody,
      detail: {
        summary: "Deactivate a template",
        description: "Refused while an active programme links it (`template_in_use`).",
        operationId: "deactivateBulletinTemplate",
        responses: { "200": { description: "Deactivated" }, ...writeResponses },
      },
    }
  );
