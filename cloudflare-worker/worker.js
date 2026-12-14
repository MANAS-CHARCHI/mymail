/**
 * Free Cloudflare Email Worker for manascharchi.com
 *
 * Forwards every email received by Cloudflare Email Routing (free tier)
 * directly to your FastAPI mailbox container without needing a paid Mailgun plan.
 *
 * Required Worker Environment Variables (Cloudflare Dashboard -> Worker -> Settings -> Variables):
 *   MAILBOX_WEBHOOK_URL = https://mail.manascharchi.com/api/webhooks/cloudflare/inbound
 *   WEBHOOK_SECRET      = <same value as CLOUDFLARE_WEBHOOK_SECRET in .env>
 */
export default {
  async email(message, env, ctx) {
    if (!env.MAILBOX_WEBHOOK_URL || !env.WEBHOOK_SECRET) {
      message.setReject("Mailbox Worker is missing MAILBOX_WEBHOOK_URL or WEBHOOK_SECRET.");
      return;
    }

    const rawBuffer = await new Response(message.raw).arrayBuffer();

    const response = await fetch(env.MAILBOX_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "message/rfc822",
        "X-Webhook-Secret": env.WEBHOOK_SECRET,
        "X-Envelope-From": message.from || "",
        "X-Envelope-To": message.to || "",
      },
      body: rawBuffer,
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      message.setReject(`Mailbox webhook returned ${response.status}: ${detail}`);
    }
  },
};
