## Storage, Email & Single Sign-On

SignuDoc supports pluggable infrastructure drivers via environment variables:

- **Object Storage (`STORAGE_DRIVER`):**
  - `local` (default): Stores files on disk under `.data/storage`.
  - `blob`: Uses Vercel Blob storage.
  - `s3`: Stores documents, signatures, and certificates in AWS S3 or any S3-compatible object store (`AWS_REGION`, `AWS_S3_BUCKET`, `AWS_S3_ENDPOINT`, `AWS_S3_FORCE_PATH_STYLE`).
- **Transactional Email (`EMAIL_DRIVER`):**
  - `capture` (default in dev): Writes outbound emails as JSON files in `.data/outbox`.
  - `resend`: Sends email via Resend (`RESEND_API_KEY`).
  - `sendgrid`: Sends email via Twilio SendGrid v3 (`SENDGRID_API_KEY`, `SENDGRID_FROM_EMAIL`).
- **Single Sign-On (`SSO_ISSUER`):**
  - Supports any OpenID Connect (OIDC) provider—including **Microsoft Entra ID**, Okta, and Google Workspace—via `SSO_ISSUER`, `SSO_CLIENT_ID`, `SSO_CLIENT_SECRET`, and `SSO_NAME`.

See [`docs/integrations-s3-sendgrid-sso.md`](docs/integrations-s3-sendgrid-sso.md) for production setup and local Docker/mock verification instructions.
