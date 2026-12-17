import assert from "node:assert/strict";
import { test } from "node:test";

import { HOSTED_BRANDING } from "../branding.ts";
import {
  buildAccountLine,
  buildSigningInvitationEmail,
} from "./signing-invitation-email.ts";

// The legal footer links to pages on this site.
process.env.APP_URL ??= "https://sign.example.test";

const invitation = (part11?: boolean) =>
  buildSigningInvitationEmail({
    branding: { ...HOSTED_BRANDING, productName: "Harbour Records" },
    envelopeTitle: "Batch record",
    part11,
    senderName: "Ada Admin",
    signerEmail: "pat@example.com",
    signerName: "Pat Signer",
    signingUrl: "https://sign.example.com/sign/token",
  });

test("an ordinary invitation says no account is needed (issue #232)", () => {
  const message = invitation();

  assert.match(
    message.textBody,
    /You do not need a Harbour Records account to sign\./,
  );
  assert.match(
    message.htmlBody ?? "",
    /<p>You do not need a Harbour Records account to sign\.<\/p>/,
  );
});

test("a Part 11 invitation asks for the signer's own account (issue #232)", () => {
  const message = invitation(true);
  const expected =
    "You will be asked for the email address and password of your own Harbour Records account to sign.";

  assert.ok(!message.textBody.includes("do not need"));
  assert.ok(!(message.htmlBody ?? "").includes("do not need"));
  assert.ok(message.textBody.includes(expected));
  assert.ok((message.htmlBody ?? "").includes(`<p>${expected}</p>`));
});

test("the account line follows the requested action", () => {
  assert.equal(
    buildAccountLine("SignuDoc", "approve"),
    "You do not need a SignuDoc account to approve.",
  );
  assert.equal(
    buildAccountLine("SignuDoc", "sign", true),
    "You will be asked for the email address and password of your own SignuDoc account to sign.",
  );
});
