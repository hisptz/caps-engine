import { Elysia } from "elysia";
import { GroupService } from "@/services/api/modules/groups/service.ts";
import {
  createGroupBody,
  idParams,
  listGroupsQuery,
  updateGroupBody,
} from "@/services/api/modules/groups/model.ts";

const groupService = new GroupService();

export const groupsModule = new Elysia({ prefix: "/groups", tags: ["Parallel groups"] })
  .get("/", ({ query }) => groupService.listGroups(query), {
    query: listGroupsQuery,
    detail: {
      summary: "List parallel groups",
      description:
        "List groups of pipelines a connector starts at once, optionally of one workflow",
      operationId: "listGroups",
      responses: { "200": { description: "Group list" } },
    },
  })
  .post(
    "/",
    ({ body, set }) => {
      set.status = 201;
      return groupService.createGroup(body);
    },
    {
      body: createGroupBody,
      detail: {
        summary: "Create parallel group",
        description:
          "Name several pipelines of a workflow that a connector can start at once. To continue once they all finish, add a merge that waits for them.",
        operationId: "createGroup",
        responses: {
          "201": { description: "Created group" },
          "400": { description: "Validation error, or pipelines outside the workflow" },
          "404": { description: "Workflow not found" },
          "409": { description: "Name already used in this workflow" },
        },
      },
    }
  )
  .get("/:id", ({ params }) => groupService.getGroup(params.id), {
    params: idParams,
    detail: {
      summary: "Get parallel group",
      operationId: "getGroup",
      responses: {
        "200": { description: "Group detail" },
        "404": { description: "Group not found" },
      },
    },
  })
  .put("/:id", ({ params, body }) => groupService.updateGroup(params.id, body), {
    params: idParams,
    body: updateGroupBody,
    detail: {
      summary: "Update parallel group",
      operationId: "updateGroup",
      responses: {
        "200": { description: "Updated group" },
        "400": { description: "Validation error, or pipelines outside the workflow" },
        "404": { description: "Group not found" },
        "409": { description: "Name taken, or a connector starting it would loop" },
      },
    },
  })
  .delete("/:id", ({ params }) => groupService.deleteGroup(params.id), {
    params: idParams,
    detail: {
      summary: "Delete parallel group",
      operationId: "deleteGroup",
      responses: {
        "200": { description: "Deleted group" },
        "404": { description: "Group not found" },
        "409": { description: "A connector starts this group" },
      },
    },
  });
