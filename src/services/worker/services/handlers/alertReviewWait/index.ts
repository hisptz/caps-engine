import { ProgrammeStatus } from "@db/client";
import {
  StepPermanentError,
  StepWaitingError,
  type StepHandler,
} from "@/services/worker/types/service.ts";
import { getPredictionAlerts, type ChapAlert } from "@/services/worker/utils/chap.ts";
import { sendMessageConversation } from "@/services/worker/utils/dhis2.ts";
import { programmeRolesSchema, type ProgrammeRole } from "@/shared/bulletin/access.ts";
import { createDbClient } from "@/shared/clients/db.ts";
import { describeError } from "@/shared/utils/error.ts";
import { alertReviewWaitConfigSchema } from "./schemas/config.ts";

const DAY_MS = 86_400_000;

/**
 * Handler: alert-review-wait
 *
 * Waits until every alert a prediction raised is approved or declined in CHAP. Nothing is held
 * between checks (StepWaitingError). A prediction without alerts passes straight away.
 *
 * Expected input (from prediction-poll): { result: string; predictionSetupId?: number }, where
 * `result` is the prediction's ID in CHAP. As the first step of a pipeline it reads
 * `predictionId` and `predictionSetupId` from its config instead, which a connector can fill in.
 *
 * Output: the input, plus { approved: number; declined: number }
 */
export const alertReviewWait: StepHandler = {
  async execute(ctx) {
    const config = alertReviewWaitConfigSchema.parse(ctx.handlerConfig ?? {});
    const input = ctx.input as { result?: string; predictionSetupId?: number | null } | undefined;
    const predictionId = config.predictionId ?? input?.result;
    const predictionSetupId = config.predictionSetupId ?? input?.predictionSetupId;
    if (!predictionId) {
      throw new StepPermanentError(
        "alert-review-wait doesn't know which prediction to wait for: place it after prediction-poll, or have a connector fill in predictionId"
      );
    }
    const waitedMs = Date.now() - (ctx.stepExecution.startedAt ?? new Date()).getTime();
    const waitAgain = (message: string, state: Record<string, unknown>) =>
      new StepWaitingError(message, { retryAfterMs: config.intervalMinutes * 60_000, state });

    const notify = async (role: ProgrammeRole, subject: string, text: string) => {
      if (!config.notify || !predictionSetupId) return;
      try {
        await messageProgrammes(String(predictionSetupId), role, subject, text);
      } catch (error) {
        await ctx.log("WARN", "Could not send the DHIS2 message", { error: describeError(error) });
      }
    };

    let alerts: ChapAlert[];
    try {
      alerts = await getPredictionAlerts(predictionId);
    } catch (error) {
      if (waitedMs > config.timeoutDays * DAY_MS) throw error;
      await ctx.log("WARN", "Could not read the alerts from CHAP; will check again", {
        error: describeError(error),
      });
      throw waitAgain("CHAP could not be reached", ctx.waitState ?? {});
    }

    const count = (decision: ChapAlert["approved"]) =>
      alerts.filter((alert) => alert.approved === decision).length;
    const pending = count("pending");

    if (pending > 0) {
      if (waitedMs > config.timeoutDays * DAY_MS) {
        throw new StepPermanentError(
          `${pending} of ${alerts.length} alerts are still undecided after ${config.timeoutDays} days`
        );
      }
      if (!ctx.waitState?.asked) {
        await ctx.log("INFO", `Waiting for a decision on ${pending} alerts`, { predictionId });
        await notify(
          "programmeManager",
          "Alerts to review",
          `A new prediction raised ${alerts.length} alerts and ${pending} need your decision. Approve or decline each one in the Bulletin app; a bulletin can be generated once all are decided.`
        );
      }
      throw waitAgain(`${pending} of ${alerts.length} alerts not decided yet`, { asked: true });
    }

    const result = { ...input, approved: count("approved"), declined: count("declined") };
    await ctx.log("INFO", "Every alert is decided", result);
    await notify(
      "programmeOfficer",
      "Ready to generate a bulletin",
      alerts.length > 0
        ? `All alerts of the latest prediction are decided: ${result.approved} approved, ${result.declined} declined. You can generate the bulletin in the Bulletin app.`
        : "The latest prediction raised no alerts. You can generate the bulletin in the Bulletin app."
    );
    return result;
  },
};

/** Messages the people in a role on every active programme that uses the prediction setup. */
async function messageProgrammes(
  predictionSetupId: string,
  role: ProgrammeRole,
  subject: string,
  text: string
) {
  const prisma = createDbClient();
  const programmes = await prisma.programme
    .findMany({
      where: {
        status: ProgrammeStatus.ACTIVE,
        predictionSetup: { array_contains: [{ id: predictionSetupId }] },
      },
      select: { name: true, roles: true },
    })
    .finally(() => prisma.$disconnect());
  for (const { name, roles } of programmes) {
    const { users, userGroups } = programmeRolesSchema.parse(roles)[role];
    if (users.length + userGroups.length === 0) continue;
    await sendMessageConversation({
      subject: `${name}: ${subject}`,
      text,
      users: users.map((user) => user.id),
      userGroups: userGroups.map((group) => group.id),
    });
  }
}
