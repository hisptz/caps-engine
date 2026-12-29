-- CreateEnum
CREATE TYPE "BulletinStatus" AS ENUM ('DRAFT', 'IN_REVIEW', 'CERTIFIED', 'SENDING', 'DISSEMINATED', 'SUPERSEDED');

-- CreateEnum
CREATE TYPE "BulletinPdfStatus" AS ENUM ('PENDING', 'READY', 'FAILED');

-- CreateEnum
CREATE TYPE "BulletinDeliveryStatus" AS ENUM ('QUEUED', 'SENT', 'DELIVERED', 'FAILED');

-- CreateTable
CREATE TABLE "bulletins" (
    "id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "status" "BulletinStatus" NOT NULL DEFAULT 'DRAFT',
    "programmeId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "templateVersion" INTEGER NOT NULL,
    "orgUnitId" TEXT NOT NULL,
    "orgUnitName" TEXT NOT NULL,
    "orgUnitLevel" INTEGER NOT NULL,
    "period" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "replacesId" TEXT,
    "correction" JSONB,
    "sentBack" JSONB,
    "source" JSONB NOT NULL,
    "chapRunId" TEXT,
    "content" JSONB NOT NULL,
    "recipients" JSONB NOT NULL,
    "channels" TEXT[],
    "finalRecipients" JSONB,
    "certifiedAt" TIMESTAMP(3),
    "certifiedById" TEXT,
    "certifiedByUsername" TEXT,
    "sendingStartsAt" TIMESTAMP(3),
    "disseminatedAt" TIMESTAMP(3),
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT NOT NULL,
    "createdByUsername" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT NOT NULL,
    "updatedByUsername" TEXT NOT NULL,

    CONSTRAINT "bulletins_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulletin_files" (
    "bulletinId" TEXT NOT NULL,
    "html" TEXT NOT NULL,
    "htmlSize" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "pdfStatus" "BulletinPdfStatus" NOT NULL DEFAULT 'PENDING',
    "pdfAttempts" INTEGER NOT NULL DEFAULT 0,
    "pdfDueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "pdf" BYTEA,
    "pdfSize" INTEGER,
    "pdfPages" INTEGER,

    CONSTRAINT "bulletin_files_pkey" PRIMARY KEY ("bulletinId")
);

-- CreateTable
CREATE TABLE "bulletin_deliveries" (
    "id" UUID NOT NULL,
    "bulletinId" TEXT NOT NULL,
    "recipientKey" TEXT NOT NULL,
    "recipientName" TEXT NOT NULL,
    "recipientType" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "address" TEXT,
    "status" "BulletinDeliveryStatus" NOT NULL DEFAULT 'QUEUED',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dueAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastError" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "bulletin_deliveries_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulletin_events" (
    "id" SERIAL NOT NULL,
    "bulletinId" TEXT NOT NULL,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" TEXT NOT NULL,
    "callerId" TEXT,
    "callerUsername" TEXT,
    "outcome" TEXT NOT NULL,

    CONSTRAINT "bulletin_events_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "bulletins_replacesId_key" ON "bulletins"("replacesId");

-- CreateIndex
CREATE INDEX "bulletins_status_updatedAt_idx" ON "bulletins"("status", "updatedAt");

-- CreateIndex
CREATE INDEX "bulletins_chapRunId_idx" ON "bulletins"("chapRunId");

-- CreateIndex
CREATE UNIQUE INDEX "bulletins_one_open" ON "bulletins"("programmeId", "templateId", "orgUnitId", "period") WHERE (status IN ('DRAFT', 'IN_REVIEW', 'CERTIFIED'));

-- CreateIndex
CREATE INDEX "bulletin_deliveries_status_dueAt_idx" ON "bulletin_deliveries"("status", "dueAt");

-- CreateIndex
CREATE INDEX "bulletin_deliveries_recipientKey_idx" ON "bulletin_deliveries"("recipientKey");

-- CreateIndex
CREATE UNIQUE INDEX "bulletin_deliveries_bulletinId_recipientKey_channel_key" ON "bulletin_deliveries"("bulletinId", "recipientKey", "channel");

-- CreateIndex
CREATE INDEX "bulletin_events_bulletinId_idx" ON "bulletin_events"("bulletinId");

-- AddForeignKey
ALTER TABLE "bulletins" ADD CONSTRAINT "bulletins_programmeId_fkey" FOREIGN KEY ("programmeId") REFERENCES "programmes"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletins" ADD CONSTRAINT "bulletins_templateId_templateVersion_fkey" FOREIGN KEY ("templateId", "templateVersion") REFERENCES "bulletin_template_versions"("templateId", "version") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletins" ADD CONSTRAINT "bulletins_replacesId_fkey" FOREIGN KEY ("replacesId") REFERENCES "bulletins"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletin_files" ADD CONSTRAINT "bulletin_files_bulletinId_fkey" FOREIGN KEY ("bulletinId") REFERENCES "bulletins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletin_deliveries" ADD CONSTRAINT "bulletin_deliveries_bulletinId_fkey" FOREIGN KEY ("bulletinId") REFERENCES "bulletins"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletin_events" ADD CONSTRAINT "bulletin_events_bulletinId_fkey" FOREIGN KEY ("bulletinId") REFERENCES "bulletins"("id") ON DELETE CASCADE ON UPDATE CASCADE;
