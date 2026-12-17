-- AlterTable
ALTER TABLE "pipeline_connectors" ALTER COLUMN "targetPipelineId" DROP NOT NULL,
ADD COLUMN "targetGroupId" UUID,
ADD COLUMN "otherwiseGroupId" UUID;

-- AlterTable
ALTER TABLE "connector_runs" ADD COLUMN "startedExecutionIds" UUID[] DEFAULT ARRAY[]::UUID[];

-- CreateTable
CREATE TABLE "pipeline_groups" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "workflowId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "pipeline_groups_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "pipeline_group_members" (
    "groupId" UUID NOT NULL,
    "pipelineId" UUID NOT NULL,

    CONSTRAINT "pipeline_group_members_pkey" PRIMARY KEY ("groupId","pipelineId")
);

-- CreateIndex
CREATE UNIQUE INDEX "pipeline_groups_workflowId_name_key" ON "pipeline_groups"("workflowId", "name");

-- CreateIndex
CREATE INDEX "pipeline_group_members_pipelineId_idx" ON "pipeline_group_members"("pipelineId");

-- CreateIndex
CREATE INDEX "pipeline_connectors_targetGroupId_idx" ON "pipeline_connectors"("targetGroupId");

-- CreateIndex
CREATE INDEX "pipeline_connectors_otherwiseGroupId_idx" ON "pipeline_connectors"("otherwiseGroupId");

-- AddForeignKey
ALTER TABLE "pipeline_connectors" ADD CONSTRAINT "pipeline_connectors_targetGroupId_fkey" FOREIGN KEY ("targetGroupId") REFERENCES "pipeline_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_connectors" ADD CONSTRAINT "pipeline_connectors_otherwiseGroupId_fkey" FOREIGN KEY ("otherwiseGroupId") REFERENCES "pipeline_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_groups" ADD CONSTRAINT "pipeline_groups_workflowId_fkey" FOREIGN KEY ("workflowId") REFERENCES "workflows"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_group_members" ADD CONSTRAINT "pipeline_group_members_groupId_fkey" FOREIGN KEY ("groupId") REFERENCES "pipeline_groups"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "pipeline_group_members" ADD CONSTRAINT "pipeline_group_members_pipelineId_fkey" FOREIGN KEY ("pipelineId") REFERENCES "pipelines"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- A connector starts exactly one pipeline or one group, and its otherwise path at most one of them
ALTER TABLE "pipeline_connectors" ADD CONSTRAINT "pipeline_connectors_one_target"
  CHECK (("targetPipelineId" IS NULL) <> ("targetGroupId" IS NULL));
ALTER TABLE "pipeline_connectors" ADD CONSTRAINT "pipeline_connectors_one_otherwise"
  CHECK ("otherwisePipelineId" IS NULL OR "otherwiseGroupId" IS NULL);
