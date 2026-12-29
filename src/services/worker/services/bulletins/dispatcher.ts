import {
  BulletinDeliveryStatus,
  BulletinPdfStatus,
  BulletinStatus,
  type BulletinDelivery,
  type PrismaClient,
} from "@db/client";
import {
  sendEmail,
  sendMessageConversation,
  uploadMessageAttachment,
} from "@/services/worker/utils/dhis2.ts";
import { recordEvent, type FinalRecipient } from "@/shared/bulletin/bulletins.ts";
import { renderPdf } from "@/shared/clients/pdf.ts";
import { logger } from "@/shared/utils";
import { describeError } from "@/shared/utils/error.ts";

const POLL_MS = 5_000;
const MAX_ATTEMPTS = 3;
const RETRY_MS = 60_000;
// Longer than a render or a message can take: past it, the worker doing it has died
const LEASE_MS = 5 * 60_000;

const { QUEUED, SENT, DELIVERED, FAILED } = BulletinDeliveryStatus;
const { CERTIFIED, SENDING, DISSEMINATED } = BulletinStatus;

const fromNow = (ms: number) => new Date(Date.now() + ms);

/** Why a message can't go out however often it is tried; null when it can. */
function findProblem({ channel, address }: BulletinDelivery): string | null {
  switch (channel) {
    case "dhis2":
      return address ? null : "Not a DHIS2 user";
    case "email":
      return address && /^[^\s@,;<>]+@[^\s@,;<>]+$/.test(address) ? null : "No valid email address";
    default:
      return `The ${channel} channel is not set up in CAPS`;
  }
}

function addressOf({ key, type, email, phone }: FinalRecipient, channel: string) {
  if (channel === "dhis2") return type === "DHIS2_USER" ? key.slice("dhis2:".length) : null;
  return (channel === "email" ? email : phone) || null;
}

/** DHIS2 can't attach files to an email, so its reader also gets the DHIS2 message with the PDF */
function channelsOf({ type, channels }: FinalRecipient) {
  return type === "DHIS2_USER" && channels.includes("email") ? [...channels, "dhis2"] : channels;
}

/**
 * Takes certified bulletins from there: makes the PDF, sends the messages once the delay is over
 * and closes the bulletin when each has a result. All state is in the database, so a restart
 * picks up where it stopped; every item is claimed first, so several workers can run it.
 */
export class BulletinDispatcher {
  private timer: ReturnType<typeof setInterval> | null = null;
  private current: Promise<void> | null = null;
  private stopping = false;

  constructor(private readonly prisma: PrismaClient) {}

  start(): void {
    this.timer = setInterval(() => {
      this.current ??= this.tick()
        .catch((error) => void logger.error("[bulletins] Tick failed:", error))
        .finally(() => (this.current = null));
    }, POLL_MS);
    logger.info("[bulletins] Dispatcher started");
  }

  /** Lets the message being sent finish; the rest stays queued. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.stopping = true;
    await this.current;
  }

  /** Exposed for tests: everything that is due now. */
  async tick(): Promise<void> {
    await this.makePdfs();
    await this.startSending();
    await this.sendMessages();
    await this.finishSending();
  }

  private async makePdfs() {
    const due = await this.prisma.bulletinFile.findMany({
      where: { pdfStatus: BulletinPdfStatus.PENDING, pdfDueAt: { lte: new Date() } },
      select: { bulletinId: true },
      take: 10,
    });
    for (const { bulletinId } of due) {
      if (this.stopping) return;
      await this.makePdf(bulletinId);
    }
  }

  private async makePdf(bulletinId: string) {
    const [file] = await this.prisma.bulletinFile.updateManyAndReturn({
      where: { bulletinId, pdfStatus: BulletinPdfStatus.PENDING, pdfDueAt: { lte: new Date() } },
      data: { pdfAttempts: { increment: 1 }, pdfDueAt: fromNow(LEASE_MS) },
    });
    if (!file) return;
    // The bulletin may be withdrawn, and even certified again, in the meantime
    const same = { bulletinId, sha256: file.sha256, pdfStatus: BulletinPdfStatus.PENDING };
    const { template } = await this.prisma.bulletin.findUniqueOrThrow({
      where: { id: bulletinId },
      select: { template: { select: { pageOrientation: true } } },
    });
    try {
      const { pdf, pages } = await renderPdf(file.html, { orientation: template.pageOrientation });
      const { count } = await this.prisma.bulletinFile.updateMany({
        where: same,
        data: {
          pdfStatus: BulletinPdfStatus.READY,
          pdf,
          pdfSize: pdf.length,
          pdfPages: pages,
        },
      });
      if (count === 0) return;
      await recordEvent(this.prisma, {
        bulletinId,
        type: "PDF_READY",
        outcome: `${pages} pages · ${Math.ceil(pdf.length / 1024)} KB`,
      });
    } catch (error) {
      const reason = describeError(error);
      logger.warn(`[bulletins] PDF failed bulletin=${bulletinId}: ${reason}`);
      const last = file.pdfAttempts >= MAX_ATTEMPTS;
      const { count } = await this.prisma.bulletinFile.updateMany({
        where: same,
        data: last ? { pdfStatus: BulletinPdfStatus.FAILED } : { pdfDueAt: fromNow(RETRY_MS) },
      });
      if (count === 0 || !last) return;
      await recordEvent(this.prisma, { bulletinId, type: "PDF_FAILED", outcome: reason });
      await this.tellAuthors(
        bulletinId,
        "the PDF could not be made",
        `The bulletin has not been sent. ${reason}`
      );
    }
  }

  private async startSending() {
    const due = await this.prisma.bulletin.findMany({
      where: {
        status: CERTIFIED,
        sendingStartsAt: { lte: new Date() },
        file: { pdfStatus: BulletinPdfStatus.READY },
      },
      select: { id: true },
    });
    for (const { id } of due) await this.queueMessages(id);
  }

  /** One message per person and channel; for a correction, also to everyone who got the earlier version. */
  private async queueMessages(id: string) {
    await this.prisma.$transaction(async (tx) => {
      const [bulletin] = await tx.bulletin.updateManyAndReturn({
        where: { id, status: CERTIFIED, sendingStartsAt: { lte: new Date() } },
        data: { status: SENDING },
      });
      if (!bulletin) return;
      const recipients = bulletin.finalRecipients as FinalRecipient[];
      const earlier = bulletin.replacesId
        ? await tx.bulletinDelivery.findMany({
            where: { bulletinId: bulletin.replacesId, status: { in: [DELIVERED, SENT] } },
          })
        : [];
      const { count } = await tx.bulletinDelivery.createMany({
        data: [
          ...recipients.flatMap((recipient) =>
            channelsOf(recipient).map((channel) => ({
              bulletinId: id,
              recipientKey: recipient.key,
              recipientName: recipient.name,
              recipientType: recipient.type,
              channel,
              address: addressOf(recipient, channel),
            }))
          ),
          ...earlier.map(({ recipientKey, recipientName, recipientType, channel, address }) => ({
            bulletinId: id,
            recipientKey,
            recipientName,
            recipientType,
            channel,
            address,
          })),
        ],
        skipDuplicates: true,
      });
      await recordEvent(tx, {
        bulletinId: id,
        type: "SENDING_STARTED",
        outcome: `${count} messages queued`,
      });
    });
  }

  private async sendMessages() {
    // Left by a worker that died: sending again could reach someone twice, so a person decides
    await this.prisma.bulletinDelivery.updateMany({
      where: { status: SENT, updatedAt: { lte: fromNow(-LEASE_MS) } },
      data: { status: FAILED, lastError: "CAPS stopped while sending this; it may have arrived" },
    });

    let message: Awaited<ReturnType<typeof this.loadMessage>> | undefined;
    while (!this.stopping) {
      const next = await this.prisma.bulletinDelivery.findFirst({
        where: { status: QUEUED, dueAt: { lte: new Date() } },
        orderBy: [{ bulletinId: "asc" }, { id: "asc" }],
        select: { id: true },
      });
      if (!next) return;
      const [delivery] = await this.prisma.bulletinDelivery.updateManyAndReturn({
        where: { id: next.id, status: QUEUED },
        data: { status: SENT, attempts: { increment: 1 } },
      });
      if (!delivery) continue; // Another worker took it

      const problem = findProblem(delivery);
      let result: { status: BulletinDeliveryStatus; lastError: string | null; dueAt?: Date };
      try {
        if (problem) throw new Error(problem);
        if (message?.bulletinId !== delivery.bulletinId) {
          message = await this.loadMessage(delivery.bulletinId);
        }
        await send(delivery, message);
        result = { status: DELIVERED, lastError: null };
      } catch (error) {
        const last = problem !== null || delivery.attempts >= MAX_ATTEMPTS;
        result = {
          status: last ? FAILED : QUEUED,
          lastError: describeError(error).slice(0, 1000),
          dueAt: fromNow(RETRY_MS),
        };
      }
      await this.prisma.bulletinDelivery.update({ where: { id: delivery.id }, data: result });
    }
  }

  private async loadMessage(bulletinId: string) {
    const bulletin = await this.prisma.bulletin.findUniqueOrThrow({
      where: { id: bulletinId },
      select: {
        title: true,
        orgUnitName: true,
        correction: true,
        programme: { select: { name: true } },
        file: { select: { pdf: true } },
      },
    });
    const correction = bulletin.correction as { reason: string } | null;
    return {
      bulletinId,
      subject: correction ? `Correction: ${bulletin.title}` : bulletin.title,
      text: [
        bulletin.title,
        `${bulletin.programme.name} · ${bulletin.orgUnitName}`,
        correction && `This replaces the version sent earlier. Reason: ${correction.reason}`,
      ]
        .filter(Boolean)
        .join("\n\n"),
      filename: `${bulletin.title.replace(/[^\p{L}\p{N} ._-]/gu, "_")}.pdf`,
      pdf: Buffer.from(bulletin.file!.pdf!),
    };
  }

  /** Closes the bulletins whose messages all have a result. */
  private async finishSending() {
    const done = await this.prisma.bulletin.updateManyAndReturn({
      where: { status: SENDING, deliveries: { none: { status: { in: [QUEUED, SENT] } } } },
      data: { status: DISSEMINATED, disseminatedAt: new Date() },
      select: { id: true },
    });
    for (const { id } of done) {
      const [total, failed] = await Promise.all([
        this.prisma.bulletinDelivery.count({ where: { bulletinId: id } }),
        this.prisma.bulletinDelivery.count({ where: { bulletinId: id, status: FAILED } }),
      ]);
      const outcome = `${total - failed} of ${total} messages delivered`;
      await recordEvent(this.prisma, { bulletinId: id, type: "DISSEMINATED", outcome });
      await this.tellAuthors(
        id,
        failed > 0 ? `sent, ${failed} messages failed` : "sent",
        failed > 0 ? `${outcome}. Open the bulletin to see who missed it and to retry.` : outcome
      );
    }
  }

  /** A DHIS2 message to the people who generated and certified the bulletin; best effort. */
  private async tellAuthors(bulletinId: string, subject: string, text: string) {
    const { title, createdById, certifiedById } = await this.prisma.bulletin.findUniqueOrThrow({
      where: { id: bulletinId },
    });
    const users = [...new Set([createdById, certifiedById].filter((id) => id !== null))];
    await sendMessageConversation({
      subject: `${title}: ${subject}`,
      text,
      users,
      userGroups: [],
    }).catch((error) =>
      logger.warn(`[bulletins] Could not message the authors: ${describeError(error)}`)
    );
  }
}

type Message = { subject: string; text: string; filename: string; pdf: Buffer<ArrayBuffer> };

async function send({ channel, address }: BulletinDelivery, message: Message) {
  const { subject, text, filename, pdf } = message;
  if (channel === "email") {
    await sendEmail({
      address: address!,
      subject,
      text: `${text}\n\nThe bulletin is attached to the message you got in DHIS2.`,
    });
    return;
  }
  const attachment = await uploadMessageAttachment(
    new File([pdf], filename, { type: "application/pdf" })
  );
  await sendMessageConversation({
    subject,
    text: `${text}\n\nThe bulletin is attached as a PDF.`,
    users: [address!],
    userGroups: [],
    attachments: [attachment],
  });
}
