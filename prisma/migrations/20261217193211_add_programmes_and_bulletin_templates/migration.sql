-- CreateEnum
CREATE TYPE "ProgrammeStatus" AS ENUM ('SETUP', 'ACTIVE', 'INACTIVE');

-- CreateEnum
CREATE TYPE "ProgrammeSource" AS ENUM ('CHAP', 'ROUTINE');

-- CreateEnum
CREATE TYPE "ProgrammePeriodType" AS ENUM ('WEEKLY', 'MONTHLY', 'QUARTERLY');

-- CreateEnum
CREATE TYPE "BulletinTemplateEditor" AS ENUM ('BUILDER', 'CODE');

-- CreateEnum
CREATE TYPE "BulletinTemplateStatus" AS ENUM ('DRAFT', 'ACTIVE', 'INACTIVE');

-- CreateTable
CREATE TABLE "programmes" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "status" "ProgrammeStatus" NOT NULL DEFAULT 'SETUP',
    "setupStep" INTEGER,
    "source" "ProgrammeSource" NOT NULL,
    "periodType" "ProgrammePeriodType",
    "icon" TEXT,
    "roles" JSONB NOT NULL,
    "separateCertifier" BOOLEAN NOT NULL DEFAULT true,
    "predictionSetup" JSONB NOT NULL DEFAULT '[]',
    "observedData" JSONB NOT NULL DEFAULT '[]',
    "actions" JSONB NOT NULL DEFAULT '[]',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT NOT NULL,
    "createdByUsername" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT NOT NULL,
    "updatedByUsername" TEXT NOT NULL,

    CONSTRAINT "programmes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "programme_templates" (
    "programmeId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "predictionSetupId" TEXT,
    "orgUnitLevel" JSONB NOT NULL,
    "defaultRecipientListId" TEXT,
    "defaultChannels" TEXT[],

    CONSTRAINT "programme_templates_pkey" PRIMARY KEY ("programmeId","templateId")
);

-- CreateTable
CREATE TABLE "bulletin_templates" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "editor" "BulletinTemplateEditor" NOT NULL,
    "status" "BulletinTemplateStatus" NOT NULL DEFAULT 'DRAFT',
    "version" INTEGER NOT NULL DEFAULT 1,
    "pageSize" TEXT NOT NULL DEFAULT 'A4',
    "pageOrientation" TEXT NOT NULL DEFAULT 'PORTRAIT',
    "html" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "blocks" JSONB NOT NULL,
    "requires" JSONB NOT NULL,
    "warnings" JSONB NOT NULL DEFAULT '[]',
    "builder" JSONB,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT NOT NULL,
    "createdByUsername" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "updatedById" TEXT NOT NULL,
    "updatedByUsername" TEXT NOT NULL,

    CONSTRAINT "bulletin_templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "bulletin_template_versions" (
    "templateId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "pageSize" TEXT NOT NULL,
    "pageOrientation" TEXT NOT NULL,
    "html" TEXT NOT NULL,
    "sha256" TEXT NOT NULL,
    "blocks" JSONB NOT NULL,
    "requires" JSONB NOT NULL,
    "warnings" JSONB NOT NULL,
    "savedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "savedById" TEXT NOT NULL,
    "savedByUsername" TEXT NOT NULL,

    CONSTRAINT "bulletin_template_versions_pkey" PRIMARY KEY ("templateId","version")
);

-- CreateIndex
CREATE UNIQUE INDEX "programmes_name_key" ON "programmes"("name");

-- CreateIndex
CREATE INDEX "programme_templates_templateId_idx" ON "programme_templates"("templateId");

-- AddForeignKey
ALTER TABLE "programme_templates" ADD CONSTRAINT "programme_templates_programmeId_fkey" FOREIGN KEY ("programmeId") REFERENCES "programmes"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "programme_templates" ADD CONSTRAINT "programme_templates_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "bulletin_templates"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "bulletin_template_versions" ADD CONSTRAINT "bulletin_template_versions_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "bulletin_templates"("id") ON DELETE CASCADE ON UPDATE CASCADE;
