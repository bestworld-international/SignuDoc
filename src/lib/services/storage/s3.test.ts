import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";

import {
    DeleteObjectCommand,
    GetObjectCommand,
    HeadObjectCommand,
    NoSuchKey,
    NotFound,
    PutObjectCommand,
    S3ServiceException
} from "@aws-sdk/client-s3";

import { ServiceConfigurationError, assertServiceConfig } from "../service-config.ts";
import { resolveStorageDriver } from "./driver.ts";
import { CreateS3StorageService, type S3StorageClient } from "./s3.ts";
import { StorageObjectNotFoundError } from "./types.ts";

type StoredItem = {
    body: Uint8Array;
    contentType: string;
    etag: string;
};

function createFakeS3Client(initialObjects: Record<string, StoredItem> = {}) {
    const store = new Map<string, StoredItem>(Object.entries(initialObjects))
    const commands: unknown[] = []

    const client: S3StorageClient = {
        async send(command: unknown) {
            commands.push(command);

            if (command instanceof PutObjectCommand) {
                const key = command.input.Key!;
                
                if (command.input.IfNoneMatch === "*" && store.has(key)) {
                    throw new S3ServiceException({
                        $fault: "client",
                        $metadata: { httpStatusCode: 412 },
                        name: "PreconditionFailed",
                    });
                }

                const body = 
                    command.input.Body instanceof Uint8Array ? command.input.Body
                        : new Uint8Array(Buffer.from(String(command.input.Body ?? "")));
                
                store.set(key, {
                    body,
                    contentType: command.input.ContentType ?? "application/octet-stream",
                    etag: `"etag-${key}"`
                })

                return { ETag: `"etag-${key}"`};
            }

            if (command instanceof GetObjectCommand) {
                const key = command.input.Key!;
                const item = store.get(key);

                if (!item) {
                    throw new NoSuchKey({
                        $metadata: { httpStatusCode: 404 },
                        message: "The specified key does not exist.",
                    });
                }

                return {
                    Body: {
                        async transformToByteArray() {
                            return item.body;
                        },
                        transformToWebStream() {
                            return new ReadableStream<Uint8Array>({
                                start(controller) {
                                    controller.enqueue(item.body);
                                    controller.close();
                                }
                            });
                        }
                    },
                    ContentLength: item.body.byteLength,
                    ContentType: item.contentType,
                    ETag: item.etag,
                };
            }

            if (command instanceof HeadObjectCommand) {
                const key = command.input.Key!;
                const item = store.get(key)

                if (!item) {
                    throw new NotFound({
                        $metadata: { httpStatusCode: 404 },
                        message: "Not Found",
                    });
                }

                return {
                    ContentLength: item.body.byteLength,
                    ContentType: item.contentType,
                    ETag: item.etag
                };
            }

            if (command instanceof DeleteObjectCommand) {
                store.delete(command.input.Key!);
                return {};
            }

            throw new Error("Unsupported command in fake s3 client.");
        }
    };

    return { client, store, commands };
}

test("resolveStorageDriver selects s3 and CreateS3StorageService validates required env vars", () => {
    assert.equal(resolveStorageDriver({ STORAGE_DRIVER: "s3" }), "s3");

    /**
     * Missing both AWS_REGION and AWS_S3_BUCKET when neither
     * bucketName nor client is passed.
     */
    assert.throws(
        () => CreateS3StorageService({ env: {} }),
        ServiceConfigurationError
    );

    /**
     * Missing AWS_REGION even when bucketName is explicitly provided
     * (since client is omiited).
     */
    assert.throws(
        () => CreateS3StorageService({ bucketName: "signudoc-bucket", env: {}}),
        ServiceConfigurationError
    );
});

test("putObject and getObject normalize keys, store binary bytes, and return full object metadata", async () => {
    const { client, store, commands } = createFakeS3Client();
    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    const pdfBytes = new Uint8Array(
        Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n")
    );

    const putResult = await storage.putObject({
        key: "/envelopes/env-1/original.pdf",
        body: pdfBytes,
        contentType: "application/pdf",
    });

    assert.deepEqual(putResult, {
        bucketName: "signudoc-test",
        key: "envelopes/env-1/original.pdf",
    });

    assert.equal(store.has("envelopes/env-1/original.pdf"), true);
    assert.equal(commands.length, 1);
    assert.ok(commands[0] instanceof PutObjectCommand);
    assert.equal(commands[0].input.IfNoneMatch, undefined);

    const fetched = await storage.getObject("envelopes/env-1/original.pdf");
    assert.deepEqual(fetched, {
        body: pdfBytes,
        bucketName:"signudoc-test",
        contentLength: pdfBytes.byteLength,
        contentType: "application/pdf",
        etag: '"etag-envelopes/env-1/original.pdf"',
        key: "envelopes/env-1/original.pdf",
    });
});

test("putObject overwrites existing objects by default unless keepExisting is true", async () =>{
    const initialBytes = new Uint8Array(Buffer.from("initial-pdf"));
    const updatedBytes = new Uint8Array(Buffer.from("updated-pdf"));

    const { client, store } = createFakeS3Client({
        "envelopes/env-2/sealed.pdf": {
            body: initialBytes,
            contentType: "application/pdf",
            etag: '"etag-initial"',
        }
    });

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    /**
     * KeepExisting: true -> send IfNoneMatch: "*",
     * ignores 412 PreconditionFailed, keeps original bytes
     */
    const keptResult = await storage.putObject({
        key: "envelopes/env-2/sealed.pdf",
        body: updatedBytes,
        contentType: "application/pdf",
        keepExisting: true,
    });

    assert.deepEqual(keptResult, {
        bucketName: "signudoc-test",
        key: "envelopes/env-2/sealed.pdf",
    });

    assert.deepEqual(store.get("envelopes/env-2/sealed.pdf")?.body, initialBytes);

    /**
     * keepExisting omitted/false -> overwrites existing object.
     */
    await storage.putObject({
        key: "envelopes/env-2/sealed.pdf",
        body: updatedBytes,
        contentType: "application/pdf",
    });

    assert.deepEqual(
        store.get("envelopes/env-2/sealed.pdf")?.body, updatedBytes
    );
});

test("putObject rethrows non-412 errors even when keepExisting is true", async() => {
    const failingClient: S3StorageClient = {
        async send() {
            throw new S3ServiceException({
                $fault: "server",
                $metadata: { httpStatusCode: 500 },
                name: "InternalError",
                message: "Internal Server Error",
            });
        }
    };

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client: failingClient,
    });

    await assert.rejects(
        () => storage.putObject({
            key: "envelopes/env-2/sealed.pdf",
            body: new Uint8Array([1, 2, 3]),
            contentType: "application/pdf",
            keepExisting: true,
        }),
        S3ServiceException
    );
});

test("getObectStream returns Web ReadableStream and adapts Node Readable bodies", async () => {
    const payload = new Uint8Array(Buffer.from("%PDF-1.7 streamed content"));
    const { client } = createFakeS3Client({
        "envelopes/env-3/certificate.pdf": {
            body: payload,
            contentType: "application/pdf",
            etag: '"etag-cert"',
        }
    });

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    const result = await storage.getObjectStream(
        "envelopes/env-3/certificate.pdf"
    );
    assert.equal(result.bucketName, "signudoc-test");
    assert.equal(result.contentLength, payload.byteLength);
    assert.equal(result.contentType, "application/pdf");
    assert.equal(result.key, "envelopes/env-3/certificate.pdf");

    const chunks: Buffer[] = [];
    for await (const chunk of Readable.fromWeb(result.stream as never)) {
        chunks.push(Buffer.from(chunk));
    }
    assert.deepEqual(new Uint8Array(Buffer.concat(chunks)),payload);

    /**
     * Also verify Node Readable fallback path toWebReadableStream
     */
    const nodeStreamClient: S3StorageClient = {
        async send() {
            return {
                Body: Readable.from([Buffer.from('node-stream-chunk')]),
                ContentLength: 17,
                ContentType: "text/plain",
            };
        }
    };

    const nodeStreamStorage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client: nodeStreamClient,
    });
    const nodeResult = await nodeStreamStorage.getObjectStream("notes/readme.txt");
    const reader = nodeResult.stream.getReader();
    const readChunk = await reader.read();

    assert.equal(Buffer.from(readChunk.value!).toString("utf8"), "node-stream-chunk");
});

test("getObject and getObjectStream throw StorageObjectNotFoundError on 404 NoSuchKey or empty body", async () => {
    const { client } = createFakeS3Client();
    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client
    });

    await assert.rejects(() => storage.getObject("envelopes/missing/original.pdf"),
        StorageObjectNotFoundError);
    await assert.rejects(() => storage.getObjectStream("envelopes/missing/original.pdf"),
        StorageObjectNotFoundError);

    /**
     * Empty body response also maps to StorageObjectNotFoundError
     */
    const emptyBodyClient: S3StorageClient = {
        async send() {
            return { Body: undefined };
        }
    };

    const emptyBodyStorage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client: emptyBodyClient,
    });

    await assert.rejects(() => emptyBodyStorage.getObject("envelopes/empty/original.pdf"),
        StorageObjectNotFoundError);
});

test("headObject returns exists: true with metadata when present, and exists: false on not found", async () =>{
    const sigBytes = new Uint8Array(Buffer.from("png-bytes"));
    const { client } = createFakeS3Client({
        "signatures/sig-1.png": {
            body: sigBytes,
            contentType: "image/png",
            etag: '"etag-sig-1"'
        }
    });

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    const existing = await storage.headObject("signatures/sig-1.png");
    assert.deepEqual(existing, {
        bucketName: "signudoc-test",
        contentLength: sigBytes.byteLength,
        contentType: "image/png",
        etag: '"etag-sig-1"',
        exists: true,
        key: "signatures/sig-1.png"
    });

    const missing = await storage.headObject("signatures/does-not-exist.png");
    assert.deepEqual(missing, {
        bucketName: "signudoc-test",
        exists: false,
        key: "signatures/does-not-exist.png",
    });
});

test("headObject rethrows non-404 S3 errors", async() => {
    const forbiddenClient: S3StorageClient = {
        async send() {
            throw new S3ServiceException({
                $fault: "client",
                $metadata: { httpStatusCode: 403 },
                name: "AccessDenied",
                message: "Access Denied",
            });
        }
    };

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client: forbiddenClient,
    });

    await assert.rejects(() => storage.headObject("signatures/sig-1.png"),
        S3ServiceException);
});

test("deleteObject removes stored object and succeeds idempotently on missing keys", async()=>{
    const { client, store } = createFakeS3Client({
        "pending/upload-1.pdf": {
            body: new Uint8Array(Buffer.from("%PDF-1.7 temp")),
            contentType: "application/pdf",
            etag: "etag-temp",
        }
    });

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    await storage.deleteObject("pending/upload-1.pdf")
    assert.equal(store.has("pending/upload-1.pdf"), false);

    await assert.doesNotReject(() => storage.deleteObject("pending/upload-1.pdf"));
});

test("rejects invalid or path-traverse storage keys before sending S3 commands", async() => {
    const { client, commands } = createFakeS3Client();

    const storage = CreateS3StorageService({
        bucketName: "signudoc-test",
        client,
    });

    await assert.rejects(() => storage.getObject("../secrets/env.json"));
    await assert.rejects(() => storage.headObject("envelopes//double-slash.pdf"));
    await assert.rejects(() => storage.deleteObject(""));
    await assert.rejects(() => storage.putObject({
        key: "../escape.pdf",
        body: new Uint8Array([1, 2, 3]),
        contentType: "application/pdf",
    }));
    assert.equal(commands.length, 0);
});

test("putObject enforces ServerSideEncryption AES256 by default and omits it on local http:// endpooints", async() => {
    // Default / production AWS S3 -> includes ServerSideEncryption: "AES256"
    const { client: prodClient, commands: prodCommands } =
            createFakeS3Client();

    const prodStorage = CreateS3StorageService({
        bucketName: "signudoc-prod",
        client: prodClient,
        env: { AWS_REGION: "ap-southeast-1" }
    });

    await prodStorage.putObject({
        key: "envelopes/env-1/sealed.pdf",
        body: new Uint8Array(Buffer.from("%PDF-1.7 sealed")),
        contentType: "application/pdf"
    });

    assert.equal(prodCommands.length, 1);
    assert.ok(prodCommands[0] instanceof PutObjectCommand);
    assert.equal(prodCommands[0].input.ServerSideEncryption, "AES256");

    // local http:// endpoint (e.g. RustFS) -> omits ServerSideEncryption
    const { client: localClient, commands: localCommands} =
        createFakeS3Client();
    const localStorage = CreateS3StorageService({
        bucketName: "signudoc-local",
        client: localClient,
        env: {
            AWS_REGION: "ap-southeast-1",
            AWS_S3_ENDPOINT: "http://localhost:9000",
        }
    });

    await localStorage.putObject({
        key: "envelopes/env-1/sealed.pdf",
        body: new Uint8Array(Buffer.from("%PDF-1.7 sealed")),
        contentType: "application/pdf"
    });

    assert.equal(localCommands.length, 1);
    assert.ok(localCommands[0] instanceof PutObjectCommand);
    assert.equal(localCommands[0].input.ServerSideEncryption, undefined);
});

test("CreateS3StorageService rejects non-https AWS_S3_ENDPOINT in production", async () => {
    assert.throws(
        () => CreateS3StorageService({
            env: {
                AWS_REGION: "ap-southeast-1",
                AWS_S3_BUCKET: "signudoc-prod",
                AWS_S3_ENDPOINT: "http://insecure-s3.internal:9000",
                NODE_ENV: "production"
            }
        }),
        /AWS_S3_ENDPOINT must use https:\/\/ in production/,
    );
});