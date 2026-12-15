import assert from "node:assert/strict";
import test from "node:test";

import {
    canSendEmail,
    createEmailService,
    isEmailNotConnectedError,
    resolveEmailDriver,
    type SendGridFetch,
    type TransactionalEmailMessage,
} from "./email.ts";

import {
    ServiceConfigurationError
} from "./service-config.ts";

import { registerHooks } from "node:module";

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === "next/headers") {
            return nextResolve("next/headers.js", context);
        }
        return nextResolve(specifier, context);
    }
})


type RecordedRequest = {
    body: Record<string, unknown>;
    headers: Record<string, string>;
    method: string;
    url: string;
};

type QueuedResponse = {
    body?: unknown;
    headers?: Record<string, string>;
    status: number;
};


function createFakeSendGridFetch(responses: QueuedResponse[]) {
    const requests: RecordedRequest[] = [];
    let index = 0;

    const fetchFn: SendGridFetch = async(input, init) => {
        const url = typeof input === "string" ? input: input.toString();
        const rawHeaders = (init?.headers ?? {}) as Record<string, string>;
        const rawBody = typeof init?.body === "string" ? init.body : "{}";

        requests.push({
            body: JSON.parse(rawBody) as Record<string, unknown>,
            headers: rawHeaders,
            method: init?.method ?? "GET",
            url
        });

        const next = responses[Math.min(index, responses.length -1)];
        index += 1;

        const responseText =
            next.body === undefined
            ? ""
            : typeof next.body === "string"
            ? next.body
            : JSON.stringify(next.body);

        return new Response(responseText, {
            headers: next.headers,
            status: next.status
        });
    }

    return { fetchFn, requests };
}

const SAMPLE_MESSAGE: TransactionalEmailMessage = {
    htmlBody: "<p>Please review and sign.</p>",
    subject: "Signature requested: NDA.pdf",
    template: "Signing-invite" as TransactionalEmailMessage["template"],
    textBody: "Please review and sign.",
    to: "signer@example.com"
};

test("resolveEmailDriver selects sendgrid and rejects unknown drivers", ()=>{
    assert.equal(resolveEmailDriver({EMAIL_DRIVER: "sendgrid"}), "sendgrid");
    assert.equal(resolveEmailDriver({EMAIL_DRIVER: "  SENDGRID  "}), "sendgrid");

    assert.throws(
        () => resolveEmailDriver({EMAIL_DRIVER: "mailgun"}),
        /Unknown EMAIL_DRIVER "mailgun"/,
    );
});

test("createEmailService validates SENDGRID_API_KEY and integrates with canSendEmail & isEmailNotconectedError", ()=>{
    assert.equal(canSendEmail({EMAIL_DRIVER: "sendgrid"}), false);
    assert.equal(canSendEmail({
        EMAIL_DRIVER: "sendgrid",
        SENDGRID_API_KEY: "SG.valid-key",
        SENDGRID_API_URL: "https://sendgrid.com",
    }), true);

    let caught: unknown;
    try {
        createEmailService({
            env: { 
                EMAIL_DRIVER: "sendgrid",
            },
            resolveAddresses: async () => ({
                senderAddress: "noreply@example.com",
                supportAddress: null,
            })
        });
    } catch (error) {
        caught = error;
    }

    assert.ok(caught instanceof ServiceConfigurationError);
    assert.equal(isEmailNotConnectedError(caught), true);
});

test("Send posts SendGrid v3 payload with parsed sender name, customa args, reply_to, and base64 attachments", async ()=>{
    const { fetchFn, requests } = createFakeSendGridFetch([
        {
            headers: {"x-message-id": "sg-msg-123"},
            status: 202,
        }
    ]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-secret-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async() => ({
            senderAddress: "SignuDoc <noreply@example.com>",
            supportAddress: "support@example.com",
        }),
        sendgridFetch: fetchFn
    });

    const pdfBytes = new Uint8Array(Buffer.from("%PDF-1.7 signed"));
    const result = await service.send(
        {
            ...SAMPLE_MESSAGE,
            attachments: [
                {
                    content: pdfBytes,
                    contentType: "application/pdf",
                    filename: "NDA-signed.pdf",
                }
            ]
        },
        {
            idempotencyKey: "idem-abc-1",
        }
    );

    assert.deepEqual(result, {
        accepted: ["signer@example.com"],
        messageId: "sg-msg-123",
        rejected: [],
    });

    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "https://sendgrid.com");
    assert.equal(requests[0].method, "POST");
    assert.equal(
        requests[0].headers.Authorization,
        "Bearer SG.test-secret-key",
    );
    assert.equal(requests[0].headers["Content-Type"], "application/json");
    assert.deepEqual(requests[0].body, {
        attachments: [
            {
                content: Buffer.from(pdfBytes).toString("base64"),
                disposition: "attachment",
                filename: "NDA-signed.pdf",
                type: "application/pdf",
            }
        ],
        categories: [SAMPLE_MESSAGE.template],
        content: [
            { type: "text/plain", value: "Please review and sign." },
            { type: "text/html", value: "<p>Please review and sign.</p>"}
        ],
        from: {
            email: "noreply@example.com",
            name: "SignuDoc",
        },
        personalizations: [
            {
                custom_args: {
                    idempotency_key: "idem-abc-1",
                    template: SAMPLE_MESSAGE.template,
                },
                subject: "Signature requested: NDA.pdf",
                to: [{ email: "signer@example.com" }]
            }
        ],
        reply_to: {
            email: "support@example.com"
        }
    });
});

test("send handles plain sender email without display name and prefers message.replyTo over supportAddress", async () => {
    const { fetchFn, requests } = createFakeSendGridFetch([{ status: 202 }]);
    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async() => ({
            senderAddress: "noreply@example.com",
            supportAddress: "support@example.com",
        }),
        sendgridFetch: fetchFn,
    });

    const result = await service.send({
        ...SAMPLE_MESSAGE,
        htmlBody: undefined,
        replyTo: "owner@example.com"
    });

    assert.deepEqual(result, {
        accepted: ["signer@example.com"],
        rejected: [],
    });

    assert.deepEqual(requests[0].body.from, {email: "noreply@example.com"});
    assert.deepEqual(requests[0].body.reply_to, { email: "owner@example.com"});
    assert.deepEqual(requests[0].body.content, [
        { type: "text/plain", value: "Please review and sign." }
    ]);
    assert.equal("attachments" in requests[0].body, false);
});

test("send retries on HTTP 429 using retry-after header and succeeds within retry budget", async () => {
    const waits: number[] = []
    const { fetchFn, requests } = createFakeSendGridFetch([
        { headers: { "retry-after": "2"}, status: 429 },
        { headers: {}, status: 429 },
        { headers: {"x-message-id": "sg-after-retry"}, status: 202 }
    ]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async () => ({
            senderAddress: "noreply@example.com",
            supportAddress: null,
        }),
        sendgridFetch: fetchFn,
        wait: async (ms) => {
            waits.push(ms);
        }
    });

    const result = await service.send(SAMPLE_MESSAGE);

    assert.equal(requests.length, 3);
    assert.deepEqual(waits, [2_000, 1_000]);
    assert.equal(result.messageId, "sg-after-retry");
});

test("send stops retrying after RATE_LIMIT_RETRIES(3) are throws SendGrid error", async() => {
    const waits: number[]  = [];
    const { fetchFn, requests } = createFakeSendGridFetch([
        {
            body: { errors: [{message: "Too many requests"}]},
            headers: { "retry-after": "1" },
            status: 429
        }
    ]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async() => ({
            senderAddress: "noreply@example.com",
            supportAddress: null,
        }),
        sendgridFetch: fetchFn,
        wait: async (ms) => {
            waits.push(ms);
        }
    });

    await assert.rejects(
        () => service.send(SAMPLE_MESSAGE),
        /Too many requests/,
    );

    // 1 initial attempt + 3 retries
    assert.equal(requests.length, 4);
    assert.equal(waits.length, 3);
});

test("send surfaces JSON error details and non-json status errors on 4xx/5xx", async ()=>{
    const { fetchFn: jsonErrorFetch } = createFakeSendGridFetch([
        {
            body: {
                errors: [
                    {
                        message: "The from address does not match a verified Sender Identity"
                    }
                ]
            },
            status: 403,
        }
    ]);

    const service1 = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async() => ({
            senderAddress: "unverified@example.com",
            supportAddress: null,
        }),
        sendgridFetch: jsonErrorFetch
    });

    await assert.rejects(
        () => service1.send(SAMPLE_MESSAGE),
        /does not match a verified Sender Identity/,
    );

    const { fetchFn: textErrorFetch } = createFakeSendGridFetch([
        { body: "Bad Gateway", status: 502 }
    ])

    const service2 = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async () => ({
            senderAddress: "noreply@example.com",
            supportAddress: null
        }),
        sendgridFetch: textErrorFetch,
    });

    await assert.rejects(() => service2.send(SAMPLE_MESSAGE),
        /SendGrid delivery failed \(502\)/);
});


test("SendBatch dispatches each message in order and rejects attachment", async () =>{
    const { fetchFn, requests } = createFakeSendGridFetch([
        { headers: {"x-message-id": "sg-batch-1"}, status: 202 },
        { headers: {"x-message-id": "sg-batch-2"}, status: 202 }
    ]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async () => ({
            senderAddress: "noreply@example.com",
            supportAddress: null,
        }),
        sendgridFetch: fetchFn
    })

    assert.deepEqual(await service.sendBatch([]), []);
    const results = await service.sendBatch([
        { ...SAMPLE_MESSAGE, to: "alice@example.com" },
        { ...SAMPLE_MESSAGE, to: "bob@example.com" }
    ]);

    assert.deepEqual(results, [
        {accepted: ["alice@example.com"], messageId: "sg-batch-1", rejected: []},
        {accepted: ["bob@example.com"], messageId: "sg-batch-2", rejected: []}
    ]);
    assert.equal(requests.length, 2);
    await assert.rejects(() => service.sendBatch([
        {
            ...SAMPLE_MESSAGE,
            attachments: [
                {
                    content: new Uint8Array([1, 2, 3]),
                    contentType: "application/pdf",
                    filename: "test.pdf",
                }
            ]
        }
    ]), /Attachments are not supported in sendBatch/,)
});

test("createEmailService enforces SENDGRID_API_URL presence and https:// protocol (allowing http://localhost)", () => {
    // missing SENDGRID_API_URL -> ServiceConfigurationError and canSendSemail === false
    assert.equal(
        canSendEmail({
            EMAIL_DRIVER: "sendgrid",
            SENGRID_API_KEY: "SG.valid-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        }),
        false
    );

    assert.throws(
        () => {
            createEmailService(
                {
                    env: {
                        EMAIL_DRIVER: "sendgrid",
                        SENGDGRID_API_KEY: "SG.valid-key",
                        SENDGRID_API_URL: "https://sendgrid.com",
                    }
                }
            )
        }
    , ServiceConfigurationError);

    // Non-local http:// UEL -> Error
    assert.throws( () => {
        createEmailService({
            env: {
                EMAIL_DRIVER: "sendgrid",
                SENDGRID_API_KEY: "SG.valid-key",
                SENDGRID_API_URL: "http://sendgrid.com"
            }
        })
    }, /SENDGRID_API_URL must use https:\/\//);

    // http://localhost -> allowed for local mock verification
    assert.equal(
        canSendEmail({
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.valid-key",
            SENDGRID_API_URL: "http://localhost:4010/v3/mail/send"
        }), true
    )
});

test("send strips CR/LF control characters from sender names, recipient addresses and subjects", async() => {
    const { fetchFn, requests } = createFakeSendGridFetch([{ status: 202 }]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async () => ({
            senderAddress: "Acme\r\nBcc: evil@attacker.com <noreply@example.com>",
            supportAddress: "support@example.com\r\n"
        }),
        sendgridFetch: fetchFn
    });

    await service.send({
        ...SAMPLE_MESSAGE,
        subject: "Sign NDA\r\nX-Injected: true",
        to: "signer@example.com\n"
    });

    assert.deepEqual(requests[0].body.from, {
        email: "noreply@example.com",
        name: "Acme Bcc: evil@attacker.com"
    });

    assert.deepEqual(requests[0].body.reply_to, {
        email: "support@example.com"
    });

    const personalizations = requests[0].body.personalizations as Array<{
        subject: string;
        to: Array<{ email: string }>;
    }>;
    assert.equal(personalizations[0].subject, "Sign NDA X-Injected: true");
    assert.deepEqual(personalizations[0].to, [{email: "signer@example.com"}]);
});

test("send attaches an AbortSignal timeout to every SendGrid HTTP requests", async() => {
    let capturedSignal: AbortSignal | null | undefined;

    const fetchWithSignalCheck: SendGridFetch = async (_input, init) => {
        capturedSignal = init?.signal;
        return new Response("", {
        headers: { "x-message-id": "sg-timeout-check" },
        status: 202,
        });
    };

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com"
        },
        resolveAddresses: async() => ({
            senderAddress: "noreply@example.com",
            supportAddress: null,
        }),
        sendgridFetch: fetchWithSignalCheck
    });

    await service.send(SAMPLE_MESSAGE);

    assert.ok(capturedSignal instanceof AbortSignal);
    assert.equal(capturedSignal.aborted, false);
});


test("send omits oversized attachments (>20MB) so large contracts still deliver via link", async() => {
    const { fetchFn, requests } = createFakeSendGridFetch([
        { headers: {"x-message-id": "sg-large-doc-link-only"}, status: 202 }
    ]);

    const service = createEmailService({
        env: {
            EMAIL_DRIVER: "sendgrid",
            SENDGRID_API_KEY: "SG.test-key",
            SENDGRID_API_URL: "https://sendgrid.com",
        },
        resolveAddresses: async() => ({
            senderAddress: "noreply@example.com",
            supportAddress: null,
        }),
        sendgridFetch: fetchFn
    });

    const result = await service.send({
        ...SAMPLE_MESSAGE,
        attachments: [
            {
                content: new Uint8Array(21 * 1024 * 1024),
                contentType: "application/pdf",
                filename: "huge-graphic-contract.pdf"
            }
        ]
    });

    assert.equal(result.messageId, "sg-large-doc-link-only");
    assert.equal(requests.length, 1);
    assert.equal("attachments" in requests[0].body, false);
});