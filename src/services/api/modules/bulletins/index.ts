import { Elysia } from "elysia";
import { BulletinService } from "@/services/api/modules/bulletins/service.ts";
import {
  actorBody,
  bulletinIdParams,
  certifyBody,
  correctBody,
  deliveriesQuery,
  disseminateBody,
  generateBody,
  lastDeliveryBody,
  listQuery,
  renderBody,
  returnBody,
  saveBody,
  submitBody,
  withdrawBody,
} from "@/services/api/modules/bulletins/model.ts";

const bulletins = new BulletinService();
const params = bulletinIdParams;

// The document comes from the app and opens on DHIS2's address: it may show itself, nothing more
const DOCUMENT_POLICY =
  "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const pdfResponse = ({ pdf, pages }: { pdf: Uint8Array<ArrayBuffer>; pages: number }) =>
  new Response(pdf, {
    headers: { "Content-Type": "application/pdf", "X-Page-Count": String(pages) },
  });

const detail = (operationId: string, summary: string, description?: string) => ({
  detail: { operationId, summary, description },
});

export const bulletinsModule = new Elysia({ tags: ["Bulletins"] })
  .get("/bulletins", ({ query }) => bulletins.list(query), {
    query: listQuery,
    ...detail(
      "listBulletins",
      "List bulletins, last changed first",
      "Without content and recipients. programme, status, orgUnit and chapRunId take several values, comma-separated."
    ),
  })
  .post(
    "/bulletins",
    async ({ body, set }) => {
      const { created, bulletin } = await bulletins.generate(body);
      set.status = created ? 201 : 200;
      return bulletin;
    },
    {
      body: generateBody,
      ...detail(
        "generateBulletin",
        "Generate a draft",
        "409 `bulletin_exists` (details.existingId), `programme_inactive`, `template_inactive` or `template_not_linked`. Sending an ID that already exists returns that bulletin (200)."
      ),
    }
  )
  .get("/bulletins/:id", ({ params }) => bulletins.get(params.id), {
    params,
    ...detail("getBulletin", "Get a bulletin with its content and recipients"),
  })
  .put("/bulletins/:id", ({ params, body }) => bulletins.save(params.id, body), {
    params,
    body: saveBody,
    ...detail("saveBulletin", "Save a draft", "409 `revision_conflict` or `bulletin_locked`."),
  })
  .delete("/bulletins/:id", ({ params, body }) => bulletins.delete(params.id, body), {
    params,
    body: actorBody,
    ...detail("deleteBulletin", "Delete a draft that was never certified"),
  })
  .post("/bulletins/:id/submit", ({ params, body }) => bulletins.submit(params.id, body), {
    params,
    body: submitBody,
    ...detail("submitBulletin", "Send a draft to review"),
  })
  .post("/bulletins/:id/return", ({ params, body }) => bulletins.return(params.id, body), {
    params,
    body: returnBody,
    ...detail("returnBulletin", "Return a bulletin in review to its officer, with a note"),
  })
  .post("/bulletins/:id/certify", ({ params, body }) => bulletins.certify(params.id, body), {
    params,
    body: certifyBody,
    ...detail(
      "certifyBulletin",
      "Certify a bulletin",
      "Locks it, stores the HTML and the final recipients, and schedules sending at sendingStartsAt. The PDF is made in the background. 403 `certifier_is_generator`. Repeating the request is safe."
    ),
  })
  .post("/bulletins/:id/withdraw", ({ params, body }) => bulletins.withdraw(params.id, body), {
    params,
    body: withdrawBody,
    ...detail(
      "withdrawBulletin",
      "Withdraw a certified bulletin before sending starts",
      "409 `bulletin_sent` once sending has started."
    ),
  })
  .post(
    "/bulletins/:id/versions",
    async ({ params, body, set }) => {
      const bulletin = await bulletins.correct(params.id, body);
      set.status = 201;
      return bulletin;
    },
    {
      params,
      body: correctBody,
      ...detail("correctBulletin", "Start a corrected version of a sent bulletin"),
    }
  )
  .get(
    "/bulletins/:id/html",
    async ({ params }) =>
      new Response(await bulletins.html(params.id), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy": DOCUMENT_POLICY,
        },
      }),
    { params, ...detail("getBulletinHtml", "The certified document as HTML") }
  )
  .get("/bulletins/:id/pdf", async ({ params }) => pdfResponse(await bulletins.pdf(params.id)), {
    params,
    ...detail("getBulletinPdf", "The certified document as PDF", "409 `pdf_not_ready`."),
  })
  .get("/bulletins/:id/deliveries", ({ params, query }) => bulletins.deliveries(params.id, query), {
    params,
    query: deliveriesQuery,
    ...detail("listBulletinDeliveries", "The result per recipient and channel"),
  })
  .post(
    "/bulletins/:id/disseminate",
    ({ params, body }) => bulletins.disseminate(params.id, body),
    {
      params,
      body: disseminateBody,
      ...detail(
        "disseminateBulletin",
        "Retry what failed, or send everything again",
        "RETRY_FAILED also makes the PDF again when that is what failed."
      ),
    }
  )
  .get("/bulletins/:id/events", ({ params }) => bulletins.events(params.id), {
    params,
    ...detail("listBulletinEvents", "The audit log, newest first"),
  })
  .post("/bulletin-recipients/last-delivery", ({ body }) => bulletins.lastDeliveries(body.keys), {
    body: lastDeliveryBody,
    ...detail("lastBulletinDeliveries", "The last result per recipient and channel"),
  })
  .post("/bulletin-render/pdf", async ({ body }) => pdfResponse(await bulletins.preview(body)), {
    body: renderBody,
    ...detail(
      "renderBulletinPdf",
      "Preview HTML as PDF",
      "Nothing is stored. X-Page-Count header."
    ),
  })
  .get("/bulletin-health", () => bulletins.health(), {
    ...detail("bulletinHealth", "What is set up: storage, PDF renderer and channels"),
  });
