# Self-Hosting Integrations: S3 Storage, SendGrid Email & Microsoft Entra ID SSO

SignuDoc supports S3-compatible object storage, transactional email delivery via Twilio SendGrid v3, and single sign-on (SSO) with Microsoft Entra ID (or any OpenID Connect provider).

---

## 1. S3-Compatible Object Storage (`STORAGE_DRIVER=s3`)

SignuDoc stores original PDFs, sealed PDFs, audit certificates, signature images, and document thumbnails privately in an S3 bucket.

### Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `STORAGE_DRIVER` | Yes | Set to `s3` to enable the S3 storage adapter. |
| `AWS_REGION` | Yes | AWS region (e.g., `ap-southeast-1`, `us-east-1`). |
| `AWS_S3_BUCKET` | Yes | Target S3 bucket name. |
| `AWS_ACCESS_KEY_ID` | Conditional | IAM access key ID (omit when using IAM instance roles / IRSA). |
| `AWS_SECRET_ACCESS_KEY` | Conditional | IAM secret access key. |
| `AWS_SESSION_TOKEN` | No | Temporary session token for STS credentials. |
| `AWS_S3_ENDPOINT` | No | Custom endpoint URL for S3-compatible providers (e.g., Cloudflare R2, RustFS, DigitalOcean Spaces). |
| `AWS_S3_FORCE_PATH_STYLE` | No | Set to `true` when using path-style endpoints (required for local S3 emulators). |

### Example `.env` (Production AWS S3)

```env
STORAGE_DRIVER=s3
AWS_REGION=ap-southeast-1
AWS_S3_BUCKET=your-signudoc-bucket
AWS_ACCESS_KEY_ID=AKIAXXXXXXXXXXXXXXXX
AWS_SECRET_ACCESS_KEY=xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

---

## 2. SendGrid Email Delivery (`EMAIL_DRIVER=sendgrid`)

SignuDoc sends signing invitations, reminders, and completed document copies through SendGrid's `/v3/mail/send` REST API, including automatic rate-limit (`HTTP 429` + `Retry-After`) handling and base64 attachment encoding.

### Environment Variables

| Variable | Required | Description |
| :--- | :--- | :--- |
| `EMAIL_DRIVER` | Yes | Set to `sendgrid`. |
| `SENDGRID_API_KEY` | Yes | SendGrid API key with **Mail Send** permissions. |
| `SENDGRID_FROM_EMAIL` | Recommended | Verified sender email address (or `"Display Name <email@domain.com>"`). Falls back to Organization Settings if omitted. |
| `SUPPORT_EMAIL` | No | Reply-to support address included in outbound signing emails. |
| `SENDGRID_API_URL` | No | Overrides the SendGrid endpoint (defaults to `https://sendgrid.com`). For local testing only. |

### Example `.env` (Production SendGrid)

```env
EMAIL_DRIVER=sendgrid
SENDGRID_API_KEY=SG.xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
SENDGRID_FROM_EMAIL=noreply@yourdomain.com
SUPPORT_EMAIL=support@yourdomain.com
```

> **Note:** Ensure `SENDGRID_FROM_EMAIL` (or its domain) is verified under **Sender Authentication** in your SendGrid account, or SendGrid will reject requests with `HTTP 403`.

---

## 3. Microsoft Entra ID SSO (`SSO_ISSUER`)

SignuDoc supports OpenID Connect (OIDC) single sign-on out of the box via Better Auth.

### Microsoft Entra ID App Registration

1. In the **Microsoft Entra admin center**, register a new **Web** application.
2. Set the **Redirect URI** to:
   ```text
   https://<your-signudoc-domain>/api/auth/oauth2/callback/sso
   ```
3. Under **Token configuration**, add the optional **`xms_edov`** (*Email Domain Owner Verified*) claim to the ID token so Entra users can safely link to existing SignuDoc accounts with matching email addresses.
4. Create a **Client secret** and copy its value.

### Example `.env` (Production Microsoft Entra ID)

```env
SSO_ISSUER=https://microsoftonline.com<TENANT_ID>/v2.0
SSO_CLIENT_ID=<APPLICATION_CLIENT_ID>
SSO_CLIENT_SECRET=<CLIENT_SECRET_VALUE>
SSO_NAME=Microsoft

# Optional: Enforce SSO-only login while keeping break-glass password access for admins
# PASSWORD_SIGN_IN=off
# PASSWORD_SIGN_IN_ALLOWED_EMAILS=admin@yourdomain.com
```

---

## 4. Local Verification Without Cloud Accounts

You can test the full S3, SendGrid, and OIDC SSO flows locally using Docker containers and a lightweight HTTP mock.

### A. Local S3 Storage (RustFS)

1. Start RustFS in Docker:
   ```bash
   docker run -d --name signudoc-s3 \
     -p 9000:9000 -p 9001:9001 \
     -e RUSTFS_ACCESS_KEY=minioadmin \
     -e RUSTFS_SECRET_KEY=minioadmin \
     rustfs/rustfs:latest /data
   ```
2. Open `http://localhost:9001`, log in with `minioadmin` / `minioadmin`, and create a bucket named `signudoc`.
3. Configure `.env`:
   ```env
   STORAGE_DRIVER=s3
   AWS_REGION=us-east-1
   AWS_S3_BUCKET=signudoc
   AWS_S3_ENDPOINT=http://localhost:9000
   AWS_S3_FORCE_PATH_STYLE=true
   AWS_ACCESS_KEY_ID=minioadmin
   AWS_SECRET_ACCESS_KEY=minioadmin
   ```

### B. Local SendGrid Mock Receiver

1. Start a local HTTP listener to inspect outbound SendGrid payloads and return `HTTP 202`:
   ```bash
   node -e '
   require("node:http").createServer((req, res) => {
     let body = "";
     req.on("data", (chunk) => (body += chunk));
     req.on("end", () => {
       console.log("AUTH:", req.headers.authorization);
       console.log("PAYLOAD:", JSON.stringify(JSON.parse(body), null, 2));
       res.writeHead(202, { "x-message-id": "local-sg-test-123" });
       res.end();
     });
   }).listen(4010, () => console.log("Mock SendGrid listening on :4010"));
   '
   ```
2. Add the local override to `.env` (remove before production deployment):
   ```env
   EMAIL_DRIVER=sendgrid
   SENDGRID_API_KEY=SG.local-test-key
   SENDGRID_FROM_EMAIL=mail@yourdomain.com
   SENDGRID_API_URL=http://localhost:4010/v3/mail/send
   ```

### C. Local OIDC / Microsoft Entra ID Mock (`mock-oauth2-server`)

1. Start the mock OIDC identity provider in Docker:
   ```bash
   docker run -d --name signudoc-oidc -p 8080:8080 \
     ghcr.io/navikt/mock-oauth2-server:2.1.10
   ```
2. Configure `.env`:
   ```env
   SSO_ISSUER=http://localhost:8080/default
   SSO_CLIENT_ID=signudoc-local
   SSO_CLIENT_SECRET=local-secret
   SSO_NAME=Microsoft
   ```
3. Open `http://localhost:3000/login`, click **Continue with Microsoft**, and enter the following JSON in the mock provider's **Claims** field to simulate a verified Microsoft Entra ID user:
   ```json
   {
     "email": "mike@mail.com",
     "xms_edov": true,
     "name": "mike"
   }
   ```

### D. Running Automated Unit Tests

Run the unit tests for the S3 and SendGrid adapters:
```bash
node --test src/lib/services/storage/s3.test.ts
node --test src/lib/services/email.sendgrid.test.ts
```
