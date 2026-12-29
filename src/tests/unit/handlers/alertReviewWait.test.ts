import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildMockContext, buildMockStepExecution } from "@/tests/utils/helpers.ts";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/shared/clients/db.ts", () => ({
  createDbClient: () => ({ programme: { findMany }, $disconnect: vi.fn() }),
}));
vi.mock("@/services/worker/utils/chap.ts", () => ({ getPredictionAlerts: vi.fn() }));
vi.mock("@/services/worker/utils/dhis2.ts", () => ({ sendMessageConversation: vi.fn() }));

import { getPredictionAlerts, type ChapAlert } from "@/services/worker/utils/chap.ts";
import { sendMessageConversation } from "@/services/worker/utils/dhis2.ts";
import { alertReviewWait } from "@/services/worker/services/handlers/alertReviewWait/index.ts";
import { StepPermanentError, StepWaitingError } from "@/services/worker/types/service.ts";

const input = { jobId: "job-1", result: "87", predictionSetupId: 12 };
const context = (waitState?: Record<string, unknown>, startedAt = new Date()) =>
  buildMockContext({ input, waitState, stepExecution: buildMockStepExecution({ startedAt }) });
const raised = (...decisions: ChapAlert["approved"][]) =>
  vi.mocked(getPredictionAlerts).mockResolvedValue(
    decisions.map((approved, id) => ({
      id,
      orgUnit: "ou",
      timePeriod: "p",
      level: "a",
      approved,
    }))
  );
const waitingFrom = async (ctx: ReturnType<typeof context>) => {
  const error = await alertReviewWait.execute(ctx).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(StepWaitingError);
  return error as StepWaitingError;
};

describe("alertReviewWait", () => {
  beforeEach(() => {
    vi.mocked(sendMessageConversation).mockResolvedValue();
    findMany.mockResolvedValue([
      {
        name: "Malaria",
        roles: {
          programmeOfficer: { userGroups: [{ id: "OfficerGrp1", name: "Officers" }] },
          programmeManager: { users: [{ id: "Manager0001", username: "mchirwa" }] },
        },
      },
    ]);
  });

  it("asks the managers once, then keeps waiting while an alert is undecided", async () => {
    raised("approved", "pending", "declined");
    const waiting = await waitingFrom(context());
    expect(waiting.retryAfterMs).toBe(5 * 60_000);
    expect(sendMessageConversation).toHaveBeenCalledWith(
      expect.objectContaining({ subject: "Malaria: Alerts to review", users: ["Manager0001"] })
    );
    await waitingFrom(context(waiting.state));
    expect(sendMessageConversation).toHaveBeenCalledTimes(1);
  });

  it("tells the officers once every alert is decided, and passes the input on", async () => {
    raised("approved", "declined", "declined");
    const output = await alertReviewWait.execute(context({ asked: true }));
    expect(output).toEqual({ ...input, approved: 1, declined: 2 });
    expect(sendMessageConversation).toHaveBeenCalledWith(
      expect.objectContaining({
        subject: "Malaria: Ready to generate a bulletin",
        userGroups: ["OfficerGrp1"],
      })
    );
  });

  it("passes straight away when the prediction raised no alerts, even if messaging fails", async () => {
    raised();
    vi.mocked(sendMessageConversation).mockRejectedValue(new Error("DHIS2 is down"));
    const output = await alertReviewWait.execute(context());
    expect(output).toMatchObject({ approved: 0, declined: 0 });
  });

  it("takes the prediction from a connector when it is a pipeline's first step", async () => {
    raised("approved");
    const handlerConfig = { predictionId: "91", predictionSetupId: 12 };
    const output = await alertReviewWait.execute(buildMockContext({ handlerConfig }));
    expect(getPredictionAlerts).toHaveBeenCalledWith("91");
    expect(output).toEqual({ approved: 1, declined: 0 });
    expect(sendMessageConversation).toHaveBeenCalledTimes(1);
  });

  it("keeps waiting while CHAP can't be reached", async () => {
    vi.mocked(getPredictionAlerts).mockRejectedValue(new Error("ECONNREFUSED"));
    expect((await waitingFrom(context({ asked: true }))).state).toEqual({ asked: true });
  });

  it("fails for good after the time limit, or without a prediction", async () => {
    raised("pending");
    const longAgo = new Date(Date.now() - 15 * 86_400_000);
    await expect(alertReviewWait.execute(context({}, longAgo))).rejects.toThrow(StepPermanentError);
    await expect(alertReviewWait.execute(buildMockContext({ input: {} }))).rejects.toThrow(
      StepPermanentError
    );
  });
});
