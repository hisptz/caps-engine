-- CreateEnum
CREATE TYPE "MergeWaitFor" AS ENUM ('ALL', 'ANY');

-- CreateEnum
CREATE TYPE "ConnectorCheckErrorPolicy" AS ENUM ('OTHERWISE', 'TARGET', 'FAIL');

-- AlterTable
ALTER TABLE "pipeline_merges" ADD COLUMN "waitFor" "MergeWaitFor" NOT NULL DEFAULT 'ALL';

-- AlterTable
ALTER TABLE "merge_sources" ADD COLUMN "on" "ConnectorTriggerOn",
ADD COLUMN "delayMinutes" INTEGER NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "merge_arrivals" ADD COLUMN "countsAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

-- AlterTable
ALTER TABLE "pipeline_connectors" ADD COLUMN "check" JSONB,
ADD COLUMN "onCheckError" "ConnectorCheckErrorPolicy" NOT NULL DEFAULT 'OTHERWISE';

-- AlterTable
ALTER TABLE "connector_runs" ADD COLUMN "checkResult" JSONB;

-- AlterTable
ALTER TABLE "workflows" ADD COLUMN "startPipelinesOnce" BOOLEAN NOT NULL DEFAULT false;
