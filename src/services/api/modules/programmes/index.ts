import { Elysia } from "elysia";
import { ProgrammeService } from "@/services/api/modules/programmes/service.ts";
import {
  createProgrammeBody,
  deleteProgrammeBody,
  listProgrammesQuery,
  programmeActionBody,
  programmeIdParams,
  updateProgrammeBody,
} from "@/services/api/modules/programmes/model.ts";
import { describeRoles } from "@/shared/bulletin/access.ts";

const programmeService = new ProgrammeService();

const writeResponses = {
  "400": { description: "Validation error; details.problems lists what is wrong" },
  "403": { description: "The actor's roles do not allow it (`not_permitted`)" },
  "404": { description: "No such programme" },
  "409": {
    description:
      "`revision_conflict` (details.currentRevision), `invalid_transition` or `programme_source_locked`",
  },
  "422": {
    description:
      "`template_incompatible` (details.problems) or `programme_not_ready` (details.missing)",
  },
};

export const programmesModule = new Elysia({ tags: ["Bulletin programmes"] })
  .get("/programme-roles", () => describeRoles(), {
    detail: {
      summary: "What each programme role may do",
      description:
        "The fixed permission table: programme officer, reviewer-certifier and programme manager, plus administrators (actor.admin), who may do everything.",
      operationId: "describeProgrammeRoles",
      responses: { "200": { description: "Roles and their permissions" } },
    },
  })
  .get("/programmes", ({ query }) => programmeService.listProgrammes(query), {
    query: listProgrammesQuery,
    detail: {
      summary: "List bulletin programmes",
      operationId: "listProgrammes",
      responses: { "200": { description: "{ items, pagination }" } },
    },
  })
  .post(
    "/programmes",
    async ({ body, set }) => {
      const { created, programme } = await programmeService.createProgramme(body);
      set.status = created ? 201 : 200;
      return programme;
    },
    {
      body: createProgrammeBody,
      detail: {
        summary: "Start a programme (wizard step 1, Basics)",
        description:
          "Starts as SETUP at setupStep 1. Administrators only. Sending an ID that already exists returns that programme (200), so a retried create is safe.",
        operationId: "createProgramme",
        responses: {
          "201": { description: "Created" },
          "200": { description: "A programme with this ID already exists" },
          "403": { description: "Not an administrator" },
          "409": { description: "`programme_duplicate_name`" },
        },
      },
    }
  )
  .get("/programmes/:id", ({ params }) => programmeService.getProgramme(params.id), {
    params: programmeIdParams,
    detail: {
      summary: "Get a programme",
      operationId: "getProgramme",
      responses: {
        "200": { description: "The programme" },
        "404": { description: "No such programme" },
      },
    },
  })
  .put("/programmes/:id", ({ params, body }) => programmeService.updateProgramme(params.id, body), {
    params: programmeIdParams,
    body: updateProgrammeBody,
    detail: {
      summary: "Save any part of a programme",
      description:
        "Partial save with the revision it was based on; lists (roles, predictionSetup, observedData, actions, templates) replace the stored ones. Linked templates are checked against the programme's data. Programme managers and administrators.",
      operationId: "updateProgramme",
      responses: { "200": { description: "Saved, with the next revision" }, ...writeResponses },
    },
  })
  .post(
    "/programmes/:id/activate",
    ({ params, body }) => programmeService.activateProgramme(params.id, body),
    {
      params: programmeIdParams,
      body: programmeActionBody,
      detail: {
        summary: "Finish and activate",
        description:
          "Checks roles, the prediction setup (CHAP) or the three status items (ROUTINE), an action for each status and at least one compatible template; activates the programme and the DRAFT templates it links.",
        operationId: "activateProgramme",
        responses: { "200": { description: "Activated" }, ...writeResponses },
      },
    }
  )
  .post(
    "/programmes/:id/deactivate",
    ({ params, body }) => programmeService.deactivateProgramme(params.id, body),
    {
      params: programmeIdParams,
      body: programmeActionBody,
      detail: {
        summary: "Deactivate a programme",
        description: "Stops new bulletins and hides it from programme officers.",
        operationId: "deactivateProgramme",
        responses: { "200": { description: "Deactivated" }, ...writeResponses },
      },
    }
  )
  .post(
    "/programmes/:id/reactivate",
    ({ params, body }) => programmeService.reactivateProgramme(params.id, body),
    {
      params: programmeIdParams,
      body: programmeActionBody,
      detail: {
        summary: "Reactivate a programme",
        description: "Runs the activation checks again.",
        operationId: "reactivateProgramme",
        responses: { "200": { description: "Reactivated" }, ...writeResponses },
      },
    }
  )
  .delete(
    "/programmes/:id",
    ({ params, body }) => programmeService.deleteProgramme(params.id, body),
    {
      params: programmeIdParams,
      body: deleteProgrammeBody,
      detail: {
        summary: "Delete a programme",
        description: "Administrators only. The body carries the actor.",
        operationId: "deleteProgramme",
        responses: {
          "200": { description: "Deleted" },
          "403": { description: "Not an administrator" },
          "404": { description: "No such programme" },
          "409": { description: "`programme_in_use`: it has bulletins" },
        },
      },
    }
  );
