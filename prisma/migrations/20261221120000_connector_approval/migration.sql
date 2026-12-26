-- AlterEnum
ALTER TYPE "ConnectorRunStatus" ADD VALUE 'AWAITING_APPROVAL';
ALTER TYPE "ConnectorRunStatus" ADD VALUE 'REJECTED';

-- AlterTable
ALTER TABLE "pipeline_connectors" ADD COLUMN "requiresApproval" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "connector_runs" ADD COLUMN "awaitingApprovalSince" TIMESTAMP(3),
ADD COLUMN "decidedBy" TEXT,
ADD COLUMN "decidedAt" TIMESTAMP(3),
ADD COLUMN "decisionNote" TEXT;
