"""Application settings loaded from environment variables or .env."""

from functools import lru_cache
from pathlib import Path
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration for the domain mailbox."""

    mailgun_domain: str = "manascharchi.com"
    mailgun_api_key: str = ""
    mailgun_webhook_signing_key: str = ""
    mailgun_region: str = "us"
    mailgun_default_from: str = "m@manascharchi.com"
    mailgun_dry_run: bool = False

    # Cloudflare Email Routing + Email Worker inbound shared secret
    cloudflare_webhook_secret: str = ""

    # Outbound provider: "auto", "mailgun", "resend", "smtp", or "dry_run"
    outbound_provider: str = "auto"

    # Optional Resend API (free tier supports custom domains without paid Mailgun)
    resend_api_key: str = ""

    # Optional generic SMTP (works with Brevo, Gmail App Password, Mailgun SMTP, Zoho, etc.)
    smtp_host: str = ""
    smtp_port: int = 587
    smtp_user: str = ""
    smtp_password: str = ""
    smtp_use_tls: bool = True

    allow_unsigned_webhooks: bool = False
    allow_simulate_inbound: bool = True
    dashboard_password: str = ""

    database_path: str = "./data/mailbox.db"
    cors_origins: str = "http://localhost:5173,http://127.0.0.1:5173"

    model_config = SettingsConfigDict(
        env_file=(".env", "../.env"),
        env_file_encoding="utf-8",
        extra="ignore",
    )

    @property
    def mailgun_base_url(self) -> str:
        """Return Mailgun API base URL for US or EU region."""
        if self.mailgun_region.strip().lower() == "eu":
            return "https://api.eu.mailgun.net/v3"
        return "https://api.mailgun.net/v3"

    @property
    def active_outbound_provider(self) -> str:
        """Resolve which outbound email transport is active."""
        if self.mailgun_dry_run:
            return "dry_run"
        mode = self.outbound_provider.strip().lower()
        if mode in {"mailgun", "resend", "smtp", "dry_run"}:
            return mode
        if self.resend_api_key.strip():
            return "resend"
        if self.smtp_host.strip():
            return "smtp"
        if self.mailgun_api_key.strip():
            return "mailgun"
        return "dry_run"

    @property
    def cors_origin_list(self) -> list[str]:
        """Parse comma-separated CORS origins."""
        return [o.strip() for o in self.cors_origins.split(",") if o.strip()]

    @property
    def resolved_database_path(self) -> Path:
        """Resolve SQLite path and ensure parent directory exists."""
        path = Path(self.database_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        return path


@lru_cache
def get_settings() -> Settings:
    """Return cached Settings instance."""
    return Settings()
