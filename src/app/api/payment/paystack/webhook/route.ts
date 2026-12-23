import { NextRequest, NextResponse } from "next/server";
import { getSession, reportIdFromReference } from "@/lib/session";
import { verifyWebhookSignature } from "@/lib/payments";
import { unlockAfterPayment } from "@/lib/unlock";

export async function POST(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-paystack-signature");

  if (!verifyWebhookSignature(rawBody, signature)) {
    return NextResponse.json({ error: "Invalid signature." }, { status: 401 });
  }

  const event = JSON.parse(rawBody);

  if (event.event === "charge.success") {
    const reference: string | undefined = event.data?.reference;
    const amount: unknown = event.data?.amount;
    if (reference) {
      const id = reportIdFromReference(reference);
      const session = await getSession(id);
      if (session) await unlockAfterPayment(session, id, reference, typeof amount === "number" ? amount : undefined);
    }
  }

  return NextResponse.json({ received: true });
}
