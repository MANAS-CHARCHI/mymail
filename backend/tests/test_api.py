"""Automated tests for the lightweight domain mailbox backend."""

import base64
import hashlib
import hmac
from pathlib import Path
import time

from fastapi.testclient import TestClient

from app.config import get_settings
from app.main import create_app


def make_mailgun_sig(signing_key: str, timestamp: str, token: str) -> str:
    return hmac.new(
        signing_key.encode("utf-8"),
        f"{timestamp}{token}".encode("utf-8"),
        hashlib.sha256,
    ).hexdigest()


def build_client(tmp_path: Path, monkeypatch, **env_overrides) -> TestClient:
    db_file = tmp_path / "test_mailbox.db"
    defaults = {
        "MAILGUN_DOMAIN": "manascharchi.com",
        "MAILGUN_API_KEY": "",
        "MAILGUN_WEBHOOK_SIGNING_KEY": "test-signing-key",
        "MAILGUN_DRY_RUN": "true",
        "CLOUDFLARE_WEBHOOK_SECRET": "",
        "RESEND_API_KEY": "",
        "SMTP_HOST": "",
        "OUTBOUND_PROVIDER": "auto",
        "ALLOW_UNSIGNED_WEBHOOKS": "false",
        "ALLOW_SIMULATE_INBOUND": "true",
        "DASHBOARD_PASSWORD": "",
        "DATABASE_PATH": str(db_file),
    }
    defaults.update(env_overrides)
    for k, v in defaults.items():
        monkeypatch.setenv(k, v)
    get_settings.cache_clear()
    app = create_app()
    return TestClient(app)


def test_inbound_webhook_signature_and_storage(tmp_path: Path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)
    ts = str(int(time.time()))
    token = "abc123token"
    sig = make_mailgun_sig("test-signing-key", ts, token)

    # Invalid signature must be rejected
    bad_resp = client.post(
        "/api/webhooks/mailgun/inbound",
        data={
            "timestamp": ts,
            "token": token,
            "signature": "invalid",
            "from": "Bob <bob@example.com>",
            "To": "m@manascharchi.com",
            "subject": "Bad Sig",
            "body-plain": "Should reject",
        },
    )
    assert bad_resp.status_code == 401

    # Valid signature + attachment must store in inbox
    good_resp = client.post(
        "/api/webhooks/mailgun/inbound",
        data={
            "timestamp": ts,
            "token": token,
            "signature": sig,
            "from": "Alice <alice@example.com>",
            "To": "hello@manascharchi.com",
            "subject": "Domain Inquiry",
            "body-plain": "Hello Manas, testing inbound email.",
            "body-html": "<p>Hello <b>Manas</b>, testing inbound email.</p>",
            "Message-Id": "<msg-001@example.com>",
        },
        files={"attachment-1": ("hello.txt", b"attachment content", "text/plain")},
    )
    assert good_resp.status_code == 200
    payload = good_resp.json()
    assert payload["status"] == "stored"
    email_id = payload["id"]

    # Duplicate Message-Id should not create a duplicate row
    dup_resp = client.post(
        "/api/webhooks/mailgun/inbound",
        data={
            "timestamp": ts,
            "token": token,
            "signature": sig,
            "from": "Alice <alice@example.com>",
            "To": "hello@manascharchi.com",
            "subject": "Domain Inquiry",
            "body-plain": "Hello Manas, testing inbound email.",
            "Message-Id": "<msg-001@example.com>",
        },
    )
    assert dup_resp.status_code == 200
    assert dup_resp.json()["status"] == "duplicate"

    # List inbox
    list_resp = client.get("/api/emails?folder=inbox")
    assert list_resp.status_code == 200
    data = list_resp.json()
    assert data["total"] == 1
    assert data["counts"]["inbox_unread"] == 1
    assert data["items"][0]["attachment_count"] == 1

    # Read email detail (auto marks read) and download attachment
    detail_resp = client.get(f"/api/emails/{email_id}")
    assert detail_resp.status_code == 200
    detail = detail_resp.json()
    assert detail["is_read"] is True
    assert len(detail["attachments"]) == 1
    att_id = detail["attachments"][0]["id"]

    att_resp = client.get(f"/api/attachments/{att_id}")
    assert att_resp.status_code == 200
    assert att_resp.content == b"attachment content"


def test_outbound_dry_run_and_live_mocked_and_folders(tmp_path: Path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)

    # Dry-run send stores in outbox
    send_resp = client.post(
        "/api/emails/send",
        json={
            "from_email": "m@manascharchi.com",
            "to": "friend@example.com",
            "subject": "Hello from manascharchi.com",
            "text": "Sent from our lightweight mailbox!",
            "attachments": [
                {
                    "filename": "note.txt",
                    "content_type": "text/plain",
                    "content_base64": base64.b64encode(b"hi").decode("ascii"),
                }
            ],
        },
    )
    assert send_resp.status_code == 200
    sent = send_resp.json()
    assert sent["folder"] == "outbox"
    assert sent["delivery_status"] == "dry_run"
    assert len(sent["attachments"]) == 1
    sent_id = sent["id"]

    # Reject foreign domain sender
    bad_sender = client.post(
        "/api/emails/send",
        json={
            "from_email": "spoof@otherdomain.com",
            "to": "friend@example.com",
            "subject": "No",
            "text": "No",
        },
    )
    assert bad_sender.status_code == 400

    # Move to Trash -> Restore to Outbox -> Trash -> Permanent Delete
    trash_resp = client.delete(f"/api/emails/{sent_id}")
    assert trash_resp.status_code == 200
    assert trash_resp.json()["status"] == "trashed"

    trash_list = client.get("/api/emails?folder=trash").json()
    assert trash_list["total"] == 1

    restore_resp = client.patch(f"/api/emails/{sent_id}", json={"folder": "restore"})
    assert restore_resp.status_code == 200
    assert restore_resp.json()["folder"] == "outbox"

    client.delete(f"/api/emails/{sent_id}")
    perm_resp = client.delete(f"/api/emails/{sent_id}")
    assert perm_resp.status_code == 200
    assert perm_resp.json()["status"] == "deleted"


def test_live_mailgun_send_calls_api(tmp_path: Path, monkeypatch):
    captured = {}

    async def fake_send_via_mailgun(settings, **kwargs):
        captured["domain"] = settings.mailgun_domain
        captured["kwargs"] = kwargs
        return "<live-id-123@manascharchi.com>"

    monkeypatch.setattr("app.main.send_via_mailgun", fake_send_via_mailgun)
    client = build_client(
        tmp_path,
        monkeypatch,
        MAILGUN_API_KEY="key-live-secret",
        MAILGUN_DRY_RUN="false",
    )

    resp = client.post(
        "/api/emails/send",
        json={
            "to": "recipient@example.com",
            "subject": "Live Test",
            "text": "Hello!",
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["delivery_status"] == "sent"
    assert body["message_id"] == "<live-id-123@manascharchi.com>"
    assert captured["domain"] == "manascharchi.com"
    assert captured["kwargs"]["from_addr"] == "m@manascharchi.com"


def test_dashboard_password_auth(tmp_path: Path, monkeypatch):
    client = build_client(tmp_path, monkeypatch, DASHBOARD_PASSWORD="secret-pass")

    assert client.get("/api/emails?folder=inbox").status_code == 401
    bad = client.post("/api/auth/login", json={"password": "wrong"})
    assert bad.status_code == 401

    ok = client.post("/api/auth/login", json={"password": "secret-pass"})
    assert ok.status_code == 200
    token = ok.json()["token"]

    authed = client.get(
        "/api/emails?folder=inbox",
        headers={"Authorization": f"Bearer {token}"},
    )
    assert authed.status_code == 200


def test_setup_simulate_and_frontend_bundle(tmp_path: Path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)

    root_resp = client.get("/")
    assert root_resp.status_code == 200
    assert "mymail" in root_resp.text

    health_resp = client.get("/api/health")
    assert health_resp.status_code == 200
    assert health_resp.json()["domain"] == "manascharchi.com"

    setup_resp = client.get("/api/config/setup")
    assert setup_resp.status_code == 200
    setup_data = setup_resp.json()
    assert len(setup_data["dns_records"]) == 5
    assert setup_data["webhook_url"].endswith("/api/webhooks/mailgun/inbound")

    sim_resp = client.post("/api/emails/simulate-inbound", json={})
    assert sim_resp.status_code == 200
    assert sim_resp.json()["folder"] == "inbox"


def test_cloudflare_raw_mime_inbound_webhook(tmp_path: Path, monkeypatch):
    from email.message import EmailMessage

    client = build_client(
        tmp_path,
        monkeypatch,
        CLOUDFLARE_WEBHOOK_SECRET="cf-secret-123",
    )

    msg = EmailMessage()
    msg["From"] = "Sender <sender@example.com>"
    msg["To"] = "m@manascharchi.com"
    msg["Subject"] = "Cloudflare Free Routing Test"
    msg["Message-Id"] = "<cf-msg-001@example.com>"
    msg.set_content("Plain text hello from Cloudflare.")
    msg.add_alternative("<p>HTML <b>hello</b> from Cloudflare.</p>", subtype="html")
    msg.add_attachment(b"pdf-bytes", maintype="application", subtype="pdf", filename="doc.pdf")
    raw_bytes = msg.as_bytes()

    # Wrong secret rejected
    bad = client.post(
        "/api/webhooks/cloudflare/inbound",
        content=raw_bytes,
        headers={"X-Webhook-Secret": "wrong"},
    )
    assert bad.status_code == 401

    # Valid secret stores email + HTML + text + attachment
    ok = client.post(
        "/api/webhooks/cloudflare/inbound",
        content=raw_bytes,
        headers={
            "Content-Type": "message/rfc822",
            "X-Webhook-Secret": "cf-secret-123",
            "X-Envelope-From": "sender@example.com",
            "X-Envelope-To": "m@manascharchi.com",
        },
    )
    assert ok.status_code == 200
    assert ok.json()["status"] == "stored"
    email_id = ok.json()["id"]

    # Duplicate Message-Id ignored
    dup = client.post(
        "/api/webhooks/cloudflare/inbound",
        content=raw_bytes,
        headers={"X-Webhook-Secret": "cf-secret-123"},
    )
    assert dup.status_code == 200
    assert dup.json()["status"] == "duplicate"

    detail = client.get(f"/api/emails/{email_id}").json()
    assert detail["subject"] == "Cloudflare Free Routing Test"
    assert "Plain text hello" in detail["body_text"]
    assert "<b>hello</b>" in detail["body_html"]
    assert len(detail["attachments"]) == 1
    assert detail["attachments"][0]["filename"] == "doc.pdf"


def test_resend_and_smtp_outbound_dispatch(tmp_path: Path, monkeypatch):
    captured = {}

    async def fake_resend(settings, **kwargs):
        captured["provider"] = "resend"
        captured["to"] = kwargs["to_addr"]
        return "<resend-123@resend.dev>"

    async def fake_smtp(settings, **kwargs):
        captured["provider"] = "smtp"
        captured["to"] = kwargs["to_addr"]
        return "<smtp-456@manascharchi.com>"

    monkeypatch.setattr("app.main.send_via_resend", fake_resend)
    monkeypatch.setattr("app.main.send_via_smtp", fake_smtp)

    # Test Resend auto-selection
    client = build_client(
        tmp_path,
        monkeypatch,
        MAILGUN_DRY_RUN="false",
        RESEND_API_KEY="re_test_key",
    )
    r1 = client.post(
        "/api/emails/send",
        json={"to": "friend@example.com", "subject": "Via Resend", "text": "Hi"},
    )
    assert r1.status_code == 200
    assert r1.json()["delivery_status"] == "sent"
    assert captured["provider"] == "resend"

    # Test SMTP auto-selection
    client2 = build_client(
        tmp_path,
        monkeypatch,
        MAILGUN_DRY_RUN="false",
        RESEND_API_KEY="",
        SMTP_HOST="smtp-relay.brevo.com",
    )
    r2 = client2.post(
        "/api/emails/send",
        json={"to": "friend2@example.com", "subject": "Via SMTP", "text": "Hi"},
    )
    assert r2.status_code == 200
    assert r2.json()["delivery_status"] == "sent"
    assert captured["provider"] == "smtp"


def test_pwa_manifest_service_worker_and_icons(tmp_path: Path, monkeypatch):
    client = build_client(tmp_path, monkeypatch)

    html_resp = client.get("/")
    assert html_resp.status_code == 200
    assert 'rel="manifest"' in html_resp.text
    assert html_resp.headers.get("cache-control") == "no-cache"

    manifest_resp = client.get("/manifest.webmanifest")
    assert manifest_resp.status_code == 200
    assert "application/manifest+json" in manifest_resp.headers["content-type"]
    manifest = manifest_resp.json()
    assert manifest["display"] == "standalone"
    assert manifest["short_name"] == "mymail"
    assert len(manifest["icons"]) >= 2

    sw_resp = client.get("/sw.js")
    assert sw_resp.status_code == 200
    assert "javascript" in sw_resp.headers["content-type"]
    assert sw_resp.headers.get("cache-control") == "no-cache"

    icon_192 = client.get("/icons/icon-192.png")
    assert icon_192.status_code == 200
    assert icon_192.headers["content-type"].startswith("image/png")

    icon_512 = client.get("/icons/icon-512.png")
    assert icon_512.status_code == 200
    assert icon_512.headers["content-type"].startswith("image/png")

    logo_resp = client.get("/icons/logo.png")
    assert logo_resp.status_code == 200
    assert logo_resp.headers["content-type"].startswith("image/png")

    fav_resp = client.get("/favicon.ico")
    assert fav_resp.status_code == 200


def test_reply_to_header_and_rfc_address_splitting(tmp_path: Path, monkeypatch):
    from email.message import EmailMessage
    from app.outbound import _split_addrs

    assert _split_addrs('"Charchi, Manas" <m@example.com>, alice@example.com') == [
        '"Charchi, Manas" <m@example.com>',
        "alice@example.com",
    ]

    client = build_client(
        tmp_path,
        monkeypatch,
        CLOUDFLARE_WEBHOOK_SECRET="cf-secret-123",
    )

    msg = EmailMessage()
    msg["From"] = "Notifications <noreply@service.com>"
    msg["Reply-To"] = "Support <support@service.com>"
    msg["To"] = "hello@manascharchi.com"
    msg["Subject"] = "Ticket #42"
    msg["Message-Id"] = "<ticket-42@service.com>"
    msg.set_content("Please reply to support.")

    resp = client.post(
        "/api/webhooks/cloudflare/inbound",
        content=msg.as_bytes(),
        headers={"Content-Type": "message/rfc822", "X-Webhook-Secret": "cf-secret-123"},
    )
    assert resp.status_code == 200
    detail = client.get(f"/api/emails/{resp.json()['id']}").json()
    assert detail["reply_to"] == "Support <support@service.com>"
    assert detail["to_addr"] == "hello@manascharchi.com"




